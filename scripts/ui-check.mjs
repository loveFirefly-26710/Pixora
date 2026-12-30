// Run with the disposable local server in browser-fixture.mjs.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { withTestSite } from "./browser-fixture.mjs";

await withTestSite(async ({base,browser,context,page,db,api,seedImages,out,problems}) => {
  async function capture(path,width,theme){
    const file=width+"-"+theme+"-"+path.replaceAll("/","-");
    await page.setViewportSize({width,height:width<600?844:900});
    await page.goto(base+"/healthz");
    await page.goto(base+"/#/"+path);
    await page.evaluate(theme=>localStorage.setItem("pixora-theme",theme),theme);
    await page.reload({waitUntil:"networkidle"});
    await page.evaluate(()=>document.fonts.ready);
    const stats=await page.evaluate(()=>({
      extra:document.documentElement.scrollWidth-innerWidth,
      heading:document.querySelector("h1,h2")?.textContent,
      broken:[...document.images].filter(img=>img.complete&&!img.naturalWidth).length,
      tiles:document.querySelectorAll(".igrid .tile,.px-grid .px-tile").length,
      scripts:performance.getEntriesByType("resource").filter(e=>e.name.endsWith(".js")).length
    }));
    console.log(file,JSON.stringify(stats));
    if(stats.extra>1||stats.broken||!page.url().endsWith("#/"+path))problems.push(file);
    await page.screenshot({path:join(out,file+".png")});
    if(path==="login"&&await page.locator(".tabbar:visible").count())problems.push(file+" blank tabbar");
    if(path==="workspace"||path==="albums"){
      const tiles=page.locator(path==="albums"?".igrid .tile":".px-grid .px-tile");
      if(await tiles.count()!==12)problems.push(file+" wrong tile count");
      const overlap=await tiles.evaluateAll(items=>items.some((a,i)=>items.slice(i+1).some(b=>{
        const x=a.getBoundingClientRect(),y=b.getBoundingClientRect();
        return Math.min(x.right,y.right)-Math.max(x.left,y.left)>1 && Math.min(x.bottom,y.bottom)-Math.max(x.top,y.top)>1;
      })));
      if(overlap)problems.push(file+" overlapping tiles");
      await tiles.first().locator("img").first().click({timeout:4000});
      const viewer=page.locator(".lb .lb-stage img").first();
      await viewer.waitFor({state:"visible",timeout:4000});
      const src=await viewer.getAttribute("src");
      await page.keyboard.press("ArrowRight");
      await page.waitForFunction(x=>document.querySelector(".lb .lb-stage img")?.getAttribute("src")!==x,src,{timeout:3500});
      await page.keyboard.press("Escape");
      await viewer.waitFor({state:"detached",timeout:3000});
      if(path==="workspace"){
        const reset=page.locator(".library-reset");
        if(!await reset.evaluate(el=>Math.abs(el.getBoundingClientRect().y-document.querySelector(".library-search select").getBoundingClientRect().y)<3))
          throw Error("library controls wrapped");
        const first=await tiles.first().elementHandle();
        await page.locator(".px-pick").first().check();
        await page.locator(".library-views [aria-label='列表']").click();
        await page.locator(".library-list").waitFor();
        if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1))throw Error("list overflow");
        await page.screenshot({path:join(out,file+"-list.png")});
        await page.locator(".library-views [aria-label='图片墙']").click();
        if(!await first.evaluate(el=>el.isConnected&&el.querySelector("input").checked))throw Error("lost tile or selection");
        await page.locator(".ff-advanced summary").click();
        await page.getByLabel("最小体积",{exact:true}).selectOption("1048576");
        await page.getByLabel("最大体积",{exact:true}).selectOption("524288");
        await page.getByText("最大体积不能小于最小体积",{exact:false}).waitFor({timeout:3000});
        await reset.click();
        await tiles.first().waitFor();
        await page.screenshot({path:join(out,file+"-filters.png")});
        await page.locator('.ff-advanced select[aria-label="可见性"]').selectOption("private");
        await page.locator(".library-empty:not([hidden])").waitFor({timeout:3500});
        await page.getByRole("button",{name:"重置",exact:true}).click();
        await tiles.first().waitFor({timeout:4000});
      }
    }
  }
  await capture("login",1366,"light");
  await capture("login",390,"dark");
  const { headers, samples, imageIds } = await seedImages();
  await api("admin/preferences",{about:"星海相册",recipient:""},headers);
  await api("shares",{ids:[imageIds[0]],title:"夜色萤光.webp",hours:168,protected:true,max_views:0},headers);
  await api("shares",{ids:[imageIds[1]],title:"春日花园.webp",hours:0,protected:false,max_views:0},headers);
  const guest=await browser.newPage({viewport:{width:360,height:844}});
  guest.setDefaultTimeout(6000);
  await guest.goto(base+"/#/plaza");
  await guest.locator(".px-about").click();
  await guest.getByText("星海相册",{exact:true}).waitFor();
  await guest.keyboard.press("Escape");
  await guest.locator(".igrid .tile").first().click();
  await guest.getByRole("button",{name:"获取链接"}).click();
  const mode=guest.getByLabel("链接格式",{exact:true});
  if(await mode.inputValue()!=="原图直链")throw Error("guest site default");
  for(const format of ["原图直链","Markdown","HTML","BBCode","缩略图","Markdown 缩略图","下载链接","自定义"]){
    await mode.selectOption(format);
    if(!await guest.getByLabel("链接预览").inputValue())throw Error("guest empty "+format);
  }
  await guest.setViewportSize({width:1366,height:900});
  await guest.route("**/api/v1/site",async route=>{
    const response=await route.fetch(),json=await response.json();
    json.data.music={enabled:true,source:"local",autoplay:false};
    await route.fulfill({response,json});
  });
  // Two offline sources. A silent PCM fixture exercises real browser playback.
  const silence=Buffer.alloc(44+8*16000);
  silence.write("RIFF",0);silence.writeUInt32LE(silence.length-8,4);silence.write("WAVEfmt ",8);
  silence.writeUInt32LE(16,16);silence.writeUInt16LE(1,20);silence.writeUInt16LE(1,22);
  silence.writeUInt32LE(8000,24);silence.writeUInt32LE(16000,28);
  silence.writeUInt16LE(2,32);silence.writeUInt16LE(16,34);silence.write("data",36);silence.writeUInt32LE(silence.length-44,40);
  let firstRequests=0,failFirst=true;
  await guest.evaluate(()=>localStorage.setItem("pixora-music-mode","list"));
  const tracks=["a","b"].map(id=>({id,title:"测试音频 "+id,artist:"本地测试",album:"",duration_seconds:8,
    cover_url:null,audio_url:"/test-"+id+".wav",lyric_url:null,lyrics:""}));
  await guest.route("**/test-*.wav",route=>{
    if(route.request().url().endsWith("test-a.wav")){
      ++firstRequests;
      if(failFirst)return route.fulfill({status:404,body:""});
    }
    return route.fulfill({contentType:"audio/wav",body:silence});
  });
  await guest.route("**/api/v1/music/playlist*",route=>route.fulfill({json:{data:{enabled:true,source:"local",tracks,message:null}}}));
  await guest.reload({waitUntil:"networkidle"});
  await guest.locator("[data-music-queue]:visible").first().click();
  await guest.locator(".music-panel.is-open").waitFor();
  await guest.locator(".music-panel-head").click();
  if(!await guest.locator(".music-panel.is-open").count())throw Error("music panel dismissed inside");
  const play=guest.locator(".music-panel-play");
  await guest.locator(".music-now").getByText("测试音频 a",{exact:true}).waitFor();
  await play.click();
  await guest.locator(".music-panel.is-playing .music-now").getByText("测试音频 b",{exact:true}).waitFor();
  if(firstRequests!==2)throw Error("first track must be retried once, requests="+firstRequests);
  await play.click();
  await guest.locator(".music-panel:not(.is-playing)").waitFor();
  await play.click();
  await guest.locator(".music-panel.is-playing").waitFor();
  await guest.mouse.click(100,200);
  await guest.locator('.music-panel[aria-hidden="true"]').waitFor({state:"attached"});
  failFirst=false;
  await guest.reload({waitUntil:"networkidle"});
  await guest.locator("[data-music-play]:visible").first().click();
  await guest.locator(".music-panel.is-playing .music-now").getByText("测试音频 a",{exact:true}).waitFor({state:"attached"});
  const beforeTrack = await guest.locator(".hero-artwork > img").last().getAttribute("src");
  await guest.waitForFunction(previous => {
    const current = document.querySelector(".hero-artwork > img:last-of-type");
    return current?.naturalWidth && current.getAttribute("src") !== previous;
  }, beforeTrack, {timeout: 7100});
  if (!await guest.locator(".music-panel.is-playing").count()) throw Error("roaming interrupted music");
  console.log("music play, fallback, retry, resume and independent image rotation passed");
  await guest.close();
  console.log("guest formats and about passed");
  for(const [w,t] of [[1366,"light"],[390,"dark"],[360,"light"],[1280,"dark"]]){
    for(const path of ["workspace","albums","admin/operations","admin/users","admin/hooks","teams","account/api"]){
      await capture(path,w,t);
    }
  }
  // Check live routes using the same isolated database as the screenshots.
  page.setDefaultTimeout(6000);
  const visit=async(path,selector)=>{
    await page.goto(base+"/#/"+path);
    await page.locator(selector).first().waitFor();
    await page.waitForLoadState("networkidle");
    if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1))problems.push(path+" overflow");
  };
  await page.keyboard.press("Control+k");
  const find=page.getByRole("searchbox",{name:"搜索功能"});
  await find.fill("上传限制");
  await find.press("Enter");
  await page.getByRole("button",{name:"保存上传限制"}).waitFor();
  await page.locator(".px-tabs a.active").filter({hasText:"上传限制"}).waitFor();
  await visit("albums",".igrid .pick");
  await page.getByText("关于站点",{exact:true}).first().click();
  await page.getByText("意见箱暂未开放").waitFor();
  await page.keyboard.press("Escape");
  await api("admin/preferences",{about:"星海相册",recipient:"inbox@example.com"},headers);
  await page.reload({waitUntil:"networkidle"});
  await page.locator(".px-about").click();
  const feedback=page.locator(".feedback-form");
  await feedback.getByLabel("反馈类型").selectOption("问题反馈");
  const message=feedback.getByLabel("反馈内容");
  await message.fill("太短");
  const submit=page.getByRole("button",{name:"提交反馈",exact:true});
  if(!await submit.isDisabled())throw Error("feedback minimum");
  await message.fill("我在手机上打开相册，希望能按日期筛选图片。");
  if(!await submit.isEnabled())throw Error("feedback not ready");
  await page.screenshot({path:join(out,"feedback.png")});
  await page.setViewportSize({width:360,height:844});
  if(await feedback.evaluate(f=>f.scrollWidth>f.clientWidth+1))throw Error("mobile feedback overflow");
  await page.screenshot({path:join(out,"feedback-mobile.png")});
  await page.keyboard.press("Escape");
  await api("admin/preferences",{about:"星海相册",recipient:""},headers);
  await page.setViewportSize({width:1280,height:900});
  const checks=page.locator(".igrid .pick");
  await checks.nth(1).check();
  await checks.nth(4).click({modifiers:["Shift"]});
  if(await page.locator(".igrid .pick:checked").count()!==4)problems.push("album range selection");
  if(await page.locator(".album-actions,.px-tile button").count())throw Error("duplicate card actions");
  const stars=async (name)=>{
    const response=page.waitForResponse(r=>r.url().endsWith("/favorites")&&r.request().method()==="POST");
    await page.getByRole("button",{name,exact:true}).first().click();
    const r=await response;
    if(!r.ok()||r.request().postDataJSON().ids.length!==4)throw Error("favorite batch "+r.status());
  };
  await stars("收藏");
  await page.getByRole("button",{name:"获取链接",exact:true}).first().click();
  await page.getByText("获取链接 · 4 张").waitFor();
  await page.keyboard.press("Escape");
  await stars("取消收藏");
  await page.locator(".site-directory").click();
  await page.screenshot({path:join(out,"index.png")});
  await page.setViewportSize({width:360,height:844});
  await page.locator(".site-map").getByRole("button",{name:"管理后台"}).click();
  if(await page.locator(".site-map a[href='#/shares']").count())throw Error("index filter");
  if(await page.locator(".site-map").evaluate(el=>el.scrollWidth>el.clientWidth+1))throw Error("index overflow");
  await page.locator(".site-map").getByRole("button",{name:"全部"}).click();
  await page.setViewportSize({width:1280,height:900});
  const mapSearch=page.locator(".site-map input");
  await mapSearch.fill("邮箱白名单");
  await page.locator(".site-map").getByText("站点设置",{exact:true}).waitFor();
  await mapSearch.fill("快照");
  await page.locator(".site-map").getByText("后台任务",{exact:true}).waitFor();
  await mapSearch.fill("提取码");
  if(await page.locator(".site-map a").count()!==1)throw Error("index search");
  await page.locator(".site-map").getByText("分享链接",{exact:true}).first().click();
  await page.locator(".px-share-mini img").first().waitFor();
  if(await page.locator(".px-records").getByText("复制链接",{exact:true}).count()!==2)throw Error("share links unavailable");
  await page.waitForFunction(()=>Array.from(document.querySelectorAll(".px-share-mini img")).every(i=>i.naturalWidth>0));
  await page.locator(".px-share-mini img").evaluateAll(images=>Promise.all(images.map(img=>img.decode())));
  await page.waitForTimeout(2100);
  await page.screenshot({path:join(out,"shares.png")});
  const row=page.locator(".px-records tbody tr").filter({hasText:"春日花园"});
  const shareURL=await row.getByText("预览").getAttribute("href");
  const publicHeaders={"x-pixora-share":shareURL.split("/").at(-1)+":"};
  const shared=()=>fetch(base+"/api/v1/shared/"+imageIds[1],{headers:publicHeaders});
  if(!(await shared()).ok)throw Error("share before stop");
  await row.getByText("停止分享").click();
  await page.locator(".modal").getByRole("button",{name:"停止分享"}).click();
  await row.waitFor({state:"detached"});
  if((await shared()).status!==404)throw Error("share still available");
  const reviewer=await browser.newContext();
  const tester={email:"reporter@example.com",password:randomBytes(16).toString("hex")+"Q4w"};
  await api("admin/users",{...tester,role:"user"},headers);
  const auth=await reviewer.request.post(base+"/api/v1/auth/login",{data:tester});
  const report=await reviewer.request.post(base+"/api/v1/reports",{headers:{"X-CSRF-Token":(await auth.json()).data.csrf_token},data:{image_id:imageIds[4],reason:"copyright",detail:"侵权图片测试"}});
  if(!report.ok())throw Error("submit "+report.status()+" "+await report.text());
  await visit("admin/reports",".px-reviews button.dgr");
  await page.getByText("下架图片",{exact:true}).click();
  await page.getByRole("button",{name:"确认下架"}).click();
  await page.getByText("当前没有符合条件的举报。").waitFor();
  await page.getByLabel("处理状态").selectOption("done");
  await page.getByText("已下架",{exact:true}).waitFor();
  await reviewer.close();
  console.log("share revocation and moderation passed");
  await visit("admin/images",".px-owners a");
  await page.locator(".px-owners a").first().click();
  await page.locator(".igrid .pick").first().waitFor();
  if(await page.getByText("正在查看用户",{exact:false}).count())throw Error("self view banner");
  await visit("admin/jobs",".px-form");
  await page.getByRole("button",{name:"定时计划"}).click();
  await page.getByText("保存备份计划").first().waitFor();
  await page.screenshot({path:join(out,"job-plans.png")});
  const vault=page.locator(".vault");
  await vault.getByLabel("分钟",{exact:true}).selectOption("15");
  const planSaved=page.waitForResponse(r=>r.request().method()==="GET"&&r.url().endsWith("/admin/vault"));
  await vault.getByText("保存备份计划",{exact:true}).click();
  await planSaved;
  await page.waitForLoadState("networkidle");
  if(await vault.getByLabel("分钟",{exact:true}).inputValue()!=="15")throw Error("saved plan not reflected");
  await vault.getByText("备份与快照",{exact:true}).click();
  await vault.getByRole("button",{name:"创建快照"}).first().click();
  const fileReady=page.waitForEvent("download");
  await vault.getByText("导出备份",{exact:true}).first().click();
  const vaultFile=await fileReady;
  if(!vaultFile.suggestedFilename().endsWith(".pxb"))throw Error("backup extension");
  await vault.getByText("导入与恢复",{exact:true}).click();
  await vault.getByLabel("选择加密备份").setInputFiles(await vaultFile.path());
  const imported=page.waitForResponse(r=>r.url().includes("/admin/vault/import/")&&r.url().endsWith("/1"));
  await vault.getByText("导入并校验",{exact:true}).click();
  if(!(await imported).ok())throw Error("backup import failed");
  await page.waitForLoadState("networkidle");
  await vault.getByText("恢复",{exact:true}).first().click();
  await page.getByText("确认并等待重启",{exact:true}).waitFor();
  await page.keyboard.press("Escape");
  const removeVersion=vault.getByRole("button",{name:/删除本机版本/});
  const versionCount=await removeVersion.count();
  await removeVersion.first().click();
  await page.locator(".vault-confirm").waitFor();
  await page.keyboard.press("Escape");
  if(await removeVersion.count()!==versionCount)throw Error("cancelled deletion changed versions");
  await removeVersion.first().click();
  const refreshed=page.waitForResponse(r=>r.url().endsWith("/admin/vault")&&r.request().method()==="GET");
  await page.locator(".modal").getByRole("button",{name:"确认删除"}).click();
  await refreshed;
  await page.waitForFunction(n=>document.querySelectorAll('button[aria-label^="删除本机版本"]').length===n,versionCount-1);
  console.log("schedule, snapshot, download, import, recovery confirmation and deletion passed");
  await visit("admin/operations",".px-curve svg");
  await page.locator(".px-latest img").nth(4).waitFor();
  await page.locator(".px-latest").scrollIntoViewIfNeeded();
  await page.waitForFunction(()=>Array.from(document.querySelectorAll(".px-latest img")).every(i=>i.naturalWidth>0));
  await page.screenshot({path:join(out,"recent.png")});
  await page.locator(".px-latest button").first().click();
  await page.locator(".px-preview").waitFor();
  await page.keyboard.press("Escape");
  for(const [value,n] of [["720",30],["4320",26],["168",7]]){
    await page.getByLabel("流量时间范围").selectOption(value);
    await page.waitForFunction(n=>document.querySelectorAll(".trend-plot circle").length===2*n,n);
  }
  await page.locator(".trend-hits button").last().hover();
  await page.locator(".trend-hint").waitFor();
  await page.locator(".trend-switch button").last().click();
  await page.locator(".trend-plot rect").last().waitFor();
  await page.locator(".trend-hits button").last().hover();
  await page.locator(".trend-hint").waitFor();
  await page.locator(".trend-plot").locator("..").screenshot({path:join(out,"bars.png")});
  await page.locator(".trend-switch button").first().click();
  await page.getByLabel("流量时间范围").selectOption("8760");
  await page.locator(".trend-hits button").nth(52).waitFor();
  await page.locator(".trend-switch button").last().click();
  await page.locator(".trend-plot rect").last().waitFor();
  await page.locator(".trend-hits button").nth(3).hover();
  await page.locator(".trend-hint").waitFor();
  await page.locator(".trend-switch button").first().click();
  await page.locator(".trend-plot circle").first().waitFor();
  await visit("workspace",".px-pick");
  await page.locator(".px-pick").first().check();
  await page.locator(".px-tile img").nth(3).click({modifiers:["Shift"]});
  if(await page.locator(".px-pick:checked").count()!==4)problems.push("workspace range selection");
  await stars("收藏");
  await stars("取消收藏");
  await page.locator(".px-bulk").getByText("移到相册").click();
  await page.getByLabel("目标相册").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".px-tile img").first().click();
  await page.getByRole("button",{name:"图片工具",exact:true}).click();
  await page.locator(".px-tools canvas:visible").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".px-tile img").first().click();
  await page.getByRole("button",{name:"编辑信息",exact:true}).click();
  await page.getByPlaceholder("留空则显示原始文件名").fill("回归测试图片");
  await page.locator(".sheet-foot").getByRole("button",{name:"保存",exact:true}).click();
  await page.locator(".px-tile b").filter({hasText:"回归测试图片"}).waitFor();
  await visit("admin/users",".ff-members");
  await page.getByRole("button",{name:"调配额",exact:true}).first().click();
  await page.getByText("调整个人配额",{exact:true}).waitFor();
  await page.keyboard.press("Escape");
  await visit("admin/users?usage=near_quota",".ff-members");
  await page.getByText("没有达到预警线的用户。",{exact:true}).waitFor();
  for(const [path,selector] of [
    ["admin/groups","details[open]"],["admin/images",".px-owners a"],["admin/jobs","h3"],
    ["admin/ratelimit",".card"],["admin/mail",".settings-bar"],["admin/settings",".settings-bar"],
    ["admin/settings?section=login",".settings-bar"],["admin/settings?section=appearance",".settings-bar"],
    ["admin/settings?section=images",".settings-bar"],["plaza",'input[type="search"][aria-label="搜索公开图片"]']
  ]){
    await visit(path,selector);
    console.log("checked",path);
  }
  await visit("admin/settings?section=appearance",".art-slot");
  if(await page.locator(".art-slot").count()!==5)throw Error("missing page art slots");
  const overviewArt=page.locator(".art-slot").nth(1);
  const artChanged=page.waitForResponse(r=>r.url().endsWith("/admin/settings/art"));
  await overviewArt.locator("input").setInputFiles({name:"overview.png",mimeType:"image/png",buffer:Buffer.from(samples[0],"base64")});
  if(!(await artChanged).ok())throw Error("page art upload");
  await overviewArt.getByText("自定义",{exact:true}).waitFor();
  await visit("admin/operations",".px-overview");
  if(!await page.locator(".px-overview").evaluate(el=>getComputedStyle(el).getPropertyValue("--art-overview").includes("/site/background/")))throw Error("custom overview art");
  await visit("admin/settings?section=appearance",".art-slot");
  await overviewArt.getByText("恢复默认",{exact:true}).click();
  await overviewArt.getByText("默认",{exact:true}).waitFor();
  console.log("page art upload, apply and reset passed");
  await visit("admin/settings?section=images",".settings-bar");
  const saving=page.waitForResponse(r=>r.url().endsWith("/admin/settings")&&r.request().method()==="PUT");
  await page.locator(".settings-bar .btn.pri").click();
  const saved=await saving;
  if(!saved.ok()||Object.keys(saved.request().postDataJSON()).sort().join()!=="moderation,security,thumb")
    throw Error("settings patch did not stay within section: "+saved.status());
  await page.setViewportSize({width:360,height:844});
  await visit("shares",".px-share-mini");
  await visit("workspace",".px-pick");
  await page.locator(".px-pick").first().check();
  await page.locator(".px-pick").nth(3).click({modifiers:["Shift"]});
  await page.locator(".px-bulk").getByText("已选 4 张").waitFor();
  await page.locator(".px-bulk").getByText("取消选择",{exact:true}).click();
  if(await page.locator(".px-pick:checked").count())throw Error("workspace deselection");
  await visit("albums",".igrid .pick");
  await page.locator(".igrid .pick").first().check();
  await page.locator(".albums-toolbar").getByText("获取链接",{exact:true}).waitFor();
  await page.locator(".albums-toolbar").getByText("收藏",{exact:true}).waitFor();
  if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1))throw Error("mobile selection overflow");
  await page.screenshot({path:join(out,"mobile-toolbar.png")});
  await page.locator(".px-find").click();
  await find.fill("黑名单");
  await page.locator(".px-results a").filter({hasText:"IP 黑名单"}).click();
  await page.waitForURL("**/#/admin/ip");
  await page.locator(".px-tabs .active").filter({hasText:"黑名单"}).waitFor();
  await visit("account",".nick-editor input");
  const nick=page.getByLabel("昵称",{exact:true});
  const saveName=page.getByRole("button",{name:"保存昵称"});
  for(const value of ["光","<script>","流萤".repeat(9)]){
    await nick.fill(value);
    if(await saveName.isEnabled())throw Error("invalid nickname");
  }
  await nick.fill("星海流萤");
  await nick.press("Enter");
  await page.getByText("昵称已更新").first().waitFor();
  await page.reload({waitUntil:"networkidle"});
  if(await nick.inputValue()!=="星海流萤")throw Error("nickname persistence");
  if(!await page.locator("a.avatar[title]").first().evaluate(a=>a.title.includes("星海流萤")))throw Error("avatar name stale");
  if(!await page.getByText("单文件大小",{exact:true}).isVisible())throw Error("missing file limits");
  await page.screenshot({path:join(out,"nickname-mobile.png")});
  await page.setViewportSize({width:1366,height:900});
  await nick.fill("星海流萤·夏");
  await page.screenshot({path:join(out,"profile-edit.png")});
  await nick.press("Escape");
  if(await nick.inputValue()!=="星海流萤")throw Error("nickname reset");
  await page.getByRole("link",{name:"管理默认头像合集 →"}).click();
  const add=page.locator(".avatar-layout input[type=file]");
  await add.setInputFiles(samples.slice(0,3).map((s,i)=>({name:i+".png",mimeType:"image/png",buffer:Buffer.from(s,"base64")})));
  await page.locator(".avatar-pool-item").nth(2).waitFor();
  await page.locator(".avatar-pool-x").last().click();
  const saveAvatars=page.waitForResponse(r=>r.url().endsWith("/admin/settings")&&r.request().method()==="PUT");
  await page.getByText("保存合集",{exact:true}).click();
  const patch=await saveAvatars;
  const body=patch.request().postDataJSON();
  if(!patch.ok()||Object.keys(body).join()!=="appearance"||Object.keys(body.appearance).sort().join()!=="default_avatar_album,default_avatars"||body.appearance.default_avatars.length!==2)throw Error("avatar patch");
  await page.reload({waitUntil:"networkidle"});
  await page.locator(".avatar-pool-item img").nth(1).waitFor();
  await page.waitForFunction(()=>Array.from(document.querySelectorAll(".avatar-pool-item img")).every(i=>i.naturalWidth>0&&!i.classList.contains("bad-avatar")));
  if(!body.appearance.default_avatars.includes(await page.locator("a.avatar img").first().getAttribute("src")))throw Error("avatar not applied");
  await page.screenshot({path:join(out,"avatars.png")});
  await page.setViewportSize({width:360,height:844});
  if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1))throw Error("avatars overflow");
  await page.screenshot({path:join(out,"avatars-mobile.png")});
  console.log("nickname and avatar collection passed");
  await visit("workspace",".px-pick");
  await page.locator(".px-pick").first().check();
  await page.getByRole("button",{name:"分享",exact:true}).first().click();
  await page.getByLabel("分享标题").fill("星河");
  await page.getByLabel("最多打开次数").fill("3");
  await page.getByLabel("提取码",{exact:true}).selectOption("custom");
  const code=page.getByLabel("自定义提取码",{exact:true});
  await code.fill("123");
  await page.getByText("创建分享",{exact:true}).click();
  if(!await code.evaluate(i=>!i.validity.valid))throw Error("short PIN");
  await code.fill("00Aa");
  await page.screenshot({path:join(out,"custom-mobile.png")});
  const createResponse=page.waitForResponse(r=>r.url().endsWith("/shares")&&r.request().method()==="POST");
  await page.getByText("创建分享",{exact:true}).click();
  const sharedInfo=(await (await createResponse).json()).data;
  if(sharedInfo.pin!=="00Aa")throw Error("custom PIN");
  await page.locator(".share-code b").waitFor();
  const link=await page.getByLabel("分享链接",{exact:true}).inputValue();
  if(link!==base+"/#/s/"+sharedInfo.secret)throw Error("share link format");
  await page.keyboard.press("Escape");
  const reader=await browser.newPage({viewport:{width:390,height:844}});
  reader.setDefaultTimeout(6000);
  await reader.goto(link);
  await reader.getByText(/将使用 1 次打开机会/).waitFor();
  await reader.screenshot({path:join(out,"share-receive.png")});
  const openShare=async(pin)=>{
    const resp=reader.waitForResponse(r=>r.url().endsWith("/shared")&&r.request().method()==="GET");
    await reader.getByLabel("提取码",{exact:true}).fill(pin);
    await reader.getByRole("button",{name:"查看分享"}).click();
    return await resp;
  };
  if((await openShare("00aa")).status()!==404)throw Error("case mismatch");
  const granted=await openShare("00Aa");
  if(!granted.ok())throw Error("correct custom PIN failed");
  const details=(await granted.json()).data;
  await reader.locator('.px-grid img[src^="blob:"]').first().waitFor();
  await reader.locator(".shared-wall button").first().click();
  await reader.locator(".share-full").waitFor();
  await reader.keyboard.press("Escape");
  await page.setViewportSize({width:1366,height:900});
  await visit("shares",".px-share-mini");
  await page.getByLabel("搜索分享标题").fill("星河");
  await page.waitForFunction(()=>document.querySelectorAll(".px-records tbody tr").length===1&&document.querySelector(".px-records tbody")?.textContent.includes("星河"));
  await page.getByText("查看提取码",{exact:true}).first().click();
  await page.locator(".share-code b",{hasText:"00Aa"}).waitFor();
  await page.getByRole("button",{name:"复制提取码",exact:true}).waitFor();
  await page.keyboard.press("Escape");
  await page.getByText("修改提取码",{exact:true}).first().click();
  await code.fill("New012");
  const update=page.waitForResponse(r=>r.url().endsWith("/pin")&&r.request().method()==="POST");
  await page.locator(".modal .sheet-foot .pri").click();
  if(!(await update).ok())throw Error("PIN update");
  await page.locator(".share-code b").waitFor();
  if(await page.getByLabel("分享链接",{exact:true}).inputValue()!==link)throw Error("link changed");
  await page.keyboard.press("Escape");
  const media=base+"/api/v1/shared/"+details.ids[0];
  for(const pin of ["00Aa","New012"]){
    if((await fetch(media,{headers:{"x-pixora-share":sharedInfo.secret+":"+pin,"x-pixora-visit":details.ticket}})).status!==404)throw Error("old ticket");
  }
  await reader.reload();
  if((await openShare("00Aa")).status()!==404||!(await openShare("New012")).ok())throw Error("PIN rotation");
  await page.getByText("修改提取码",{exact:true}).first().click();
  await page.getByLabel("提取码",{exact:true}).selectOption("none");
  await page.locator(".modal .sheet-foot .pri").click();
  await page.getByText("取消保护",{exact:true}).click();
  await page.getByText("已取消提取码保护",{exact:true}).waitFor();
  await page.keyboard.press("Escape");
  await reader.reload();
  await reader.getByText(/无需提取码/).waitFor();
  if(await reader.getByLabel("提取码",{exact:true}).isVisible())throw Error("unneeded PIN field");
  await reader.getByRole("button",{name:"查看分享"}).click();
  await reader.locator(".shared-wall img").first().waitFor();
  await reader.reload();
  await reader.getByText(/该链接不可用/).waitFor();
  await reader.close();
  await capture("account",1366,"light");
  await capture("admin/avatars",1366,"light");
  await page.keyboard.press("Control+k");
  await find.fill("头像库");
  await page.locator(".px-results a").filter({hasText:"默认头像合集"}).first().waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".avatar-pool-x").first().click();
  await page.locator(".avatar-pool-x").first().click();
  await page.locator(".avatar-effective").getByText(/站点图标/).waitFor();
  const clear=page.waitForResponse(r=>r.url().endsWith("/admin/settings")&&r.request().method()==="PUT");
  await page.getByText("保存合集",{exact:true}).click();
  if(!(await clear).ok())throw Error("avatar clear");
  await page.reload({waitUntil:"networkidle"});
  await page.locator("a.avatar img[src*='favicon.svg']").first().waitFor();
  console.log("custom share, guest access, filters and PIN rotation passed");
  await page.getByText("扫描未引用素材",{exact:true}).click();
  await page.getByText("没有符合清理条件的素材。").waitFor();
  for(const path of ["admin/avatars","admin/teams","admin/storage","admin/storage-policy","admin/quota","admin/ip","admin/logs","admin/sessions","admin/terms","admin/reports","account/security","account/terms","favorites","recycle","reports","albums/manage","upload","docs/api"]){
    await capture(path,360,"light");
  }
  await visit("admin/logs",".log-filters");
  const startDate=page.getByLabel("开始日期",{exact:true}),endDate=page.getByLabel("结束日期",{exact:true});
  await startDate.fill("2000-01-02");
  await endDate.fill("2000-01-01");
  await page.getByRole("button",{name:"查询",exact:true}).click();
  if(await endDate.evaluate(el=>el.validity.valid))throw Error("reversed date range");
  await startDate.fill("2000-01-01");
  await page.getByRole("button",{name:"查询",exact:true}).click();
  await page.getByText("没有符合筛选条件的日志。",{exact:true}).waitFor();
  await page.getByText("清除筛选",{exact:true}).click();
  await page.getByText("修改系统配置",{exact:true}).first().waitFor();
  if(await startDate.inputValue())throw Error("log dates not reset");
  console.log("date range validation, log query and reset passed");
  await visit("admin/teams",".team-admin .team-amount");
  if(await page.getByText("批量解散",{exact:true}).isVisible())throw Error("no teams selected");
  const slots=page.getByLabel("团队数量",{exact:true}),budget=page.getByLabel("总空间（MiB）",{exact:true});
  await slots.fill("1");
  await budget.fill("16");
  await page.getByText("保存额度",{exact:true}).click();
  await page.getByText(/已授权 1 个/).waitFor();
  const tempTeam=await api("teams",{name:"清晨相册",quota_bytes:1048576},headers);
  await page.reload({waitUntil:"networkidle"});
  await page.getByLabel("选择 清晨相册").check();
  await page.getByText("批量解散（1）",{exact:true}).click();
  await page.locator(".share-confirm").getByText("清晨相册",{exact:true}).waitFor();
  await page.keyboard.press("Escape");
  await page.getByLabel("搜索团队和额度").fill("无结果");
  await page.getByText("没有匹配的团队。",{exact:true}).waitFor();
  await page.getByLabel("搜索团队和额度").fill("");
  if(await page.getByLabel("选择 清晨相册").isChecked())throw Error("stale team selection");
  if(!tempTeam.id)throw Error("missing team id");
  const teamImages=[];
  for(const [i,data] of samples.slice(0,5).entries()){
    const res=await context.request.post(base+"/api/v1/upload",{headers,multipart:{visibility:"private",file:{name:"清晨-"+i+".png",mimeType:"image/png",buffer:Buffer.from(data,"base64")}}});
    if(!res.ok())throw Error("team sample "+res.status());
    teamImages.push((await res.json()).data.id);
  }
  await api("teams/"+tempTeam.id,{action:"add",ids:teamImages},headers);
  const previous=page.viewportSize();
  for(const width of [1366,390]){
    await page.setViewportSize({width,height:900});
    await visit("teams?id="+tempTeam.id,".team-wall .px-tile");
    await page.waitForFunction(()=>new Set([...document.querySelectorAll(".team-wall .px-tile")].map(el=>el.offsetLeft)).size>=2);
    if(await page.locator(".team-banner").evaluate(el=>getComputedStyle(el).borderLeftWidth!=="0px"))throw Error("team border");
    await page.screenshot({path:join(out,"team-"+width+".png")});
  }
  await page.setViewportSize(previous);
  await visit("admin/teams",".team-admin > .team-grants");
  console.log("responsive team wall and banner passed");
  await page.locator(".team-admin .team-grants").last().getByText("解散",{exact:true}).click();
  await page.getByText("确认解散",{exact:true}).click();
  await page.getByText(/还没有团队。/).waitFor();
  console.log("team quota, search and dissolution confirmation passed");
  const secrets=[];
  for(let i=1;i<=12;i++){
    const r=await api("shares",{ids:[imageIds[5+i%7]],title:"夏日航线 "+i,hours:1,protected:false,remind_minutes:60,project:"航线计划"},headers);
    secrets.push(r.secret);
  }
  await page.setViewportSize({width:360,height:844});
  await page.goto(base+"/#/workspace");
  await page.reload({waitUntil:"networkidle"});
  const bell=page.locator(".share-alert:visible");
  await bell.getByText("12",{exact:true}).waitFor();
  await bell.click();
  await page.waitForURL("**/#/shares?status=due");
  await page.getByText("共 12 条",{exact:true}).waitFor();
  await page.locator(".px-share-mini img").first().evaluate(img=>img.decode());
  await page.screenshot({path:join(out,"reminders-mobile.png")});
  const responsive=async name=>{
    const issues=await page.evaluate(()=>[...document.querySelectorAll(".px-nav,.px-shares,.px-table-wrap,.share-search,.share-pager,.modal,.share-bulk")]
      .filter(el=>el.clientWidth&&el.scrollWidth>el.clientWidth+2).map(el=>el.className));
    if(issues.length)problems.push(name+" overflow "+issues.join(","));
  };
  await responsive("reminders");
  await page.getByText("项目与期限",{exact:true}).first().click();
  await page.locator(".modal").getByLabel("有效期").selectOption("24");
  await page.screenshot({path:join(out,"reminders-edit.png")});
  await page.locator(".modal").getByText("保存更改",{exact:true}).click();
  await bell.getByText("11",{exact:true}).waitFor();
  await page.getByText("共 11 条",{exact:true}).waitFor();
  await page.getByLabel("筛选分享状态").selectOption("");
  await page.getByLabel("按项目筛选").selectOption("p:航线计划");
  await page.getByText("共 12 条",{exact:true}).waitFor();
  await page.getByLabel("每页条数").selectOption("10");
  await page.getByText("1 / 2",{exact:true}).waitFor();
  const choosePage=page.getByLabel("全选本页可停止的分享");
  await choosePage.check();
  await page.getByText("已选 10 条",{exact:true}).waitFor();
  await responsive("batch selection");
  await page.getByText("下一页",{exact:true}).click();
  await page.getByText("2 / 2",{exact:true}).waitFor();
  await choosePage.check();
  await page.getByText("已选 12 条",{exact:true}).waitFor();
  await page.getByText("移动到项目",{exact:true}).click();
  await page.locator(".modal input").fill("交付归档");
  await page.getByText("确认移动",{exact:true}).click();
  await page.getByText("共 0 条",{exact:true}).waitFor();
  await page.getByLabel("按项目筛选").selectOption("p:交付归档");
  await page.getByText("共 12 条",{exact:true}).waitFor();
  await page.getByLabel("每页条数").selectOption("20");
  await page.getByText("1 / 1",{exact:true}).waitFor();
  await choosePage.check();
  await page.getByText("批量停止",{exact:true}).click();
  if(await page.locator(".share-confirm li").count()!==12)throw Error("batch confirmation count");
  await responsive("stop confirmation");
  await page.screenshot({path:join(out,"batch-stop-mobile.png")});
  await page.keyboard.press("Escape");
  await page.setViewportSize({width:1366,height:900});
  await page.evaluate(()=>scrollTo(0,0));
  await page.screenshot({path:join(out,"batch-selected.png")});
  await page.getByText("批量停止",{exact:true}).click();
  const stopping=page.waitForResponse(r=>r.url().endsWith("/shares/batch")&&r.request().method()==="POST");
  await page.getByText("确认停止",{exact:true}).click();
  if((await (await stopping).json()).data.updated.length!==12)throw Error("batch stopping");
  await bell.waitFor({state:"hidden"});
  await page.getByText("共 0 条",{exact:true}).waitFor();
  if(await page.locator(".share-pick").count())throw Error("stopped records still listed");
  for(const secret of secrets){
    if((await fetch(base+"/api/v1/shared",{headers:{"x-pixora-share":secret+":"}})).ok)throw Error("stopped share still active");
  }
  console.log("asset grace, reminder adjustment, multi-page selection, project move and revocation passed");
  if(process.argv.includes("--share-load")){
    // Seed only this run's disposable database. Compare identical UI and images
    // using all rows in one response as the control, never a production server.
    const {DatabaseSync}=await import("node:sqlite");
    const fixture=new DatabaseSync(db);
    try{
      fixture.exec("PRAGMA busy_timeout=5000");
      fixture.prepare("WITH RECURSIVE counter(x) AS (VALUES (1) UNION ALL SELECT x+1 FROM counter WHERE x<1000) "+
        "INSERT INTO photo_shares(code,owner_id,title,image_ids,access_hash,expires_at,project) "+
        "SELECT printf('%064x',x),(SELECT owner_id FROM photo_shares LIMIT 1),printf('交付项目-%04d',x),?,'dummy',?,'LoadTest' FROM counter")
        .run(JSON.stringify([imageIds[0]]),Math.floor(Date.now()/1000)+86400);
    }finally{fixture.close()}
    for(const limit of [20,1000]){
      const mobile=await context.newPage();
      await mobile.setViewportSize({width:360,height:844});
      const dev=await context.newCDPSession(mobile);
      await dev.send("Performance.enable");
      await mobile.route("**/api/v1/shares?**",async route=>{
        const url=new URL(route.request().url());
        url.searchParams.set("project","LoadTest");
        if(limit===20)return route.continue({url:url.href});
        url.searchParams.delete("page");
        url.searchParams.delete("size");
        const res=await route.fetch({url:url.href});
        const json=await res.json();
        const items=json.data;
        if(items.length!==1000)throw Error("benchmark fixture");
        json.data={items,now:Math.floor(Date.now()/1000),projects:["LoadTest"],page:1,total:1000,size:1000};
        await route.fulfill({response:res,json});
      });
      const start=performance.now();
      await mobile.goto(base+"/#/shares",{waitUntil:"domcontentloaded"});
      await mobile.waitForFunction(n=>document.querySelectorAll(".share-pick").length===n,limit);
      const elapsed=Math.round(performance.now()-start);
      await dev.send("HeapProfiler.collectGarbage");
      const {metrics}=await dev.send("Performance.getMetrics");
      const value=name=>Math.round(metrics.find(m=>m.name===name).value);
      console.log("Share load, Chrome 360px",JSON.stringify({limit,elapsedMs:elapsed,heapBytes:value("JSHeapUsedSize"),nodes:value("Nodes")}));
      await mobile.close();
    }
  }
  await page.setViewportSize({width:1366,height:900});
  await visit("upload",".upload-panel");
  const visibility=page.getByLabel("上传可见性",{exact:true});
  if(await visibility.inputValue()!=="private")throw Error("default visibility");
  await visibility.selectOption("public");
  await page.locator(".settings-tip.public-warning").waitFor();
  await visibility.selectOption("private");
  const start=page.locator(".settings-actions button").first();
  for(const i of [1,2]){
    const data=await page.evaluate(i=>{
      const c=document.createElement("canvas");c.width=130+i;c.height=120;
      const p=c.getContext("2d");p.fillStyle="#057";p.fillRect(0,0,c.width,c.height);
      return c.toDataURL().split(",")[1];
    },i);
    await page.locator(".upload-panel input[type=file]").first().setInputFiles({name:"test-"+i+".png",mimeType:"image/png",buffer:Buffer.from(data,"base64")});
    await page.locator(".settings-actions button").filter({hasText:"开始上传"}).waitFor();
    const response=page.waitForResponse(r=>r.url()===base+"/api/v1/upload"&&r.request().method()==="POST");
    await start.click();
    if(!(await response).ok())throw Error("upload via UI "+i);
    await page.locator(".settings-actions button").filter({hasText:"选择图片"}).waitFor();
  }
  await page.screenshot({path:join(out,"upload-complete.png")});
  console.log("Two successive upload batches passed");
  await visit("account/api","button.chip");
  const tokenName=page.getByPlaceholder("例如：家里的笔记本");
  await tokenName.fill("UI test");
  const adminScope=page.getByRole("button",{name:"全站图库管理",exact:true});
  if(await adminScope.getAttribute("aria-pressed")!=="false")throw Error("admin scope enabled by default");
  await adminScope.click();
  await page.getByRole("button",{name:"生成 Token",exact:true}).click();
  const warning=page.getByRole("dialog",{name:"允许跨账号访问图库？"});
  await warning.getByText(/其他用户的图库/).waitFor();
  await warning.getByRole("button",{name:"取消"}).click();
  if(await tokenName.inputValue()!=="UI test")throw Error("cancel cleared form");
  console.log("Admin API permission confirmation passed");
  const accounts=await (await context.request.get(base+"/api/v1/admin/users?query="+encodeURIComponent(tester.email))).json();
  const target=accounts.data.find(row=>row.email===tester.email);
  const switched=await api("admin/users/"+target.id+"/impersonate",{},headers);
  const delegatedCookies=await context.cookies(base);
  const restored=await api("admin/impersonate/stop",{},{"X-CSRF-Token":switched.csrf_token});
  if(restored.csrf_token===switched.csrf_token)throw Error("CSRF token not rotated");
  const stale=await browser.newContext();
  await stale.addCookies(delegatedCookies);
  if((await stale.request.get(base+"/api/v1/me")).ok())throw Error("delegated session still active");
  await stale.close();
  await page.goto(base+"/#/workspace");
  await page.getByText(/登录状态已改变/).first().waitFor();
  await page.reload({waitUntil:"networkidle"});
  await page.locator(".px-pick").first().waitFor();
  console.log("Delegated session revocation and stale tab protection passed");
});
