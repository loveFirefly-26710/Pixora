import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";

const bundle = await build({
  stdin: {
    contents: `
      export {albumTree,destinations} from "./src/core/album-tree";
      export {getUploadQueue} from "./src/upload/queue";
      export {request,requestPage,bindSession,onSessionExpired} from "./src/core/api";
      export {loadLocalUploadSettings} from "./src/core/store";
      export {getState} from "./src/core/state";
      export {uploadTemplates} from "./src/core/integrations";
      export {formatLink} from "./src/core/links";
    `,
    resolveDir: process.cwd(),
  },
  define: { "import.meta.url": JSON.stringify(import.meta.url) },
  bundle: true, write: false, format: "iife", globalName: "pixora",
});
const { albumTree, destinations, getUploadQueue, getState, formatLink, uploadTemplates } = runInNewContext(
  bundle.outputFiles[0].text + "\npixora", { URL, console }
);

test("代管队列和本人队列按操作账号与目标账号隔离", () => {
  getState().user = { uid: "manager" };
  const personal = getUploadQueue();
  const first = getUploadQueue("first");
  first.setSettings({ albumId: 12, visibility: "public" });
  const second = getUploadQueue("second");
  assert.notEqual(first, personal);
  assert.notEqual(first, second);
  assert.equal(second.getSettings().albumId, null);
  assert.equal(personal.getSettings().visibility, "private");
  assert.equal(getUploadQueue("first"), first);
  assert.equal(first.getSettings().albumId, 12);
  getState().user = { uid: "another" };
  assert.notEqual(getUploadQueue("first"), first);
  assert.notEqual(getUploadQueue(), personal);
});

test("八种链接格式处理缩略图、标题转义与已有查询参数", () => {
  const image = { url: "https://img.test/a?x=1", thumb_url: "small", title: 'a]"<' };
  const link = (mode) => formatLink(image, mode, "{url} {thumb} {name}");
  assert.equal(link("原图直链"), image.url);
  assert.equal(link("缩略图"), "small");
  assert.equal(link("下载链接"), image.url + "&download=1");
  assert.equal(link("HTML"), '<img src="' + image.url + '" alt="a]&quot;&lt;">');
  assert.equal(link("BBCode"), "[img]" + image.url + "[/img]");
  assert.equal(link("Markdown"), '![a\\]"<](<' + image.url + '>)');
  assert.equal(link("Markdown 缩略图"), '[![a\\]"<](<small>)](<' + image.url + '>)');
  assert.equal(link("自定义"), image.url + " small " + image.title);
});

test("多级相册按同级顺序显示，移动时排除后代和深度超限的目录", () => {
  const make=(id,parent_id=null)=>({id,name:"A"+id,parent_id,sort_order:0});
  const items=[make(3,1),make(4,3),make(2),make(1)];
  const tree=albumTree(items);
  assert.equal(tree.map(n=>n.album.id).join(","),"1,3,4,2");
  assert.equal(tree[2].path,"A1 / A3 / A4");
  assert.equal(destinations(tree,1).map(n=>n.album.id).join(","),"2");
  const long=Array.from({length:8},(_,i)=>make(i+1,i||null));
  assert.equal(destinations(albumTree([...long,make(9)]),9).length,7);
  assert.equal(albumTree([make(1,2),make(2,1)]).length,2);
});

test("上传工具模板统一使用 V2 私有上传和令牌占位符",()=>{
  const {endpoint,picgo,sharex}=uploadTemplates("https://site.example/");
  assert.equal(endpoint,"https://site.example/api/v2/me/images");
  assert.equal(picgo.url,endpoint);
  assert.equal(sharex.RequestURL,endpoint);
  assert.equal(picgo.paramName,sharex.FileFormName);
  assert.equal(JSON.parse(picgo.customHeader).Authorization,"Bearer <PIXORA_TOKEN>");
  assert.equal(sharex.Headers.Authorization,"Bearer <PIXORA_TOKEN>");
  assert.equal(sharex.URL,"{json:"+picgo.jsonPath+"}");
});

function sandbox(fetch) {
  const saved = new Map([["pixora.upload.settings", '{"visibility":"public","tags":"legacy"}']]);
  const env = {
    URL, URLSearchParams, Headers, console, fetch,
    localStorage: { getItem: key => saved.get(key) ?? null, setItem: (key, val) => saved.set(key, val) },
  };
  const api = runInNewContext(bundle.outputFiles[0].text + "\npixora", env);
  env.document = { cookie: "pixora_csrf=first" };
  return { api, saved, env };
}

test("旧版全局偏好不会令上传变为公开，代管和未登录操作不写入个人偏好", () => {
  const { api, saved } = sandbox();
  api.getUploadQueue().setSettings({tags: "anonymous"});
  api.getState().user = {uid:"alice"};
  const queue = api.getUploadQueue();
  assert.equal(queue.getSettings().visibility, "private");
  queue.setSettings({tags:"personal",visibility:"public"});
  api.getUploadQueue("bob").setSettings({tags:"delegated"});
  assert.equal(api.loadLocalUploadSettings("alice").tags,"personal");
  assert.equal(api.loadLocalUploadSettings("bob"),null);
  api.getState().user = {uid:"bob"};
  assert.equal(api.getUploadQueue().getSettings().visibility,"private");
  assert.equal(saved.size,2);
});

test("会话已变更时不发送旧标签页的写请求和分页请求", async () => {
  let calls = 0;
  const { api, env } = sandbox(() => { calls++; });
  api.bindSession("first");
  env.document.cookie = "pixora_csrf=second";
  await assert.rejects(api.request("/me",{method:"PATCH",json:{}}), {status:409,code:"CONFLICT"});
  await assert.rejects(api.requestPage("/images"), {status:409});
  assert.equal(calls,0);
});

test("列表错误保留限流提示，登录过期只处理受保护接口", async () => {
  const errors = [429,401,401];
  const { api } = sandbox(async () => {
    const status = errors.shift();
    return Response.json({error:{code:status === 429 ? "RATE_LIMITED" : "UNAUTHORIZED"}}, {
      status, headers:{"Retry-After":"12"},
    });
  });
  const expired = [];
  api.onSessionExpired(path => expired.push(path));
  await assert.rejects(api.requestPage("/images"),{status:429,retryAfter:12});
  await assert.rejects(api.requestPage("/images"),{status:401});
  await assert.rejects(api.request("/auth/login",{json:{}}),{status:401});
  assert.deepEqual(expired,["/images"]);
});

test("代理拒绝提交时不回显错误页，也不自动重发", async () => {
  let calls = 0;
  const { api } = sandbox(async () => {
    calls++;
    return new Response("<html>internal proxy details</html>",{status:413});
  });
  await assert.rejects(api.request("/images",{json:{}}), err =>
    err.status === 413 && err.message.includes("过大") && !err.message.includes("internal") && !err.detail);
  assert.equal(calls,1);
});
