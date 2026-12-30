// Only withTestSite's disposable SQLite database is populated. No external URL or DSN is accepted.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { withTestSite } from "./browser-fixture.mjs";

const records = 50_000;
const perPage = 24;
const iterations = 20;

function seedReferences(filename, imageIds) {
  const fixture = new DatabaseSync(filename);
  try {
    fixture.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    assert.equal(fixture.prepare("SELECT COUNT(*) AS n FROM images").get().n, imageIds.length);
    assert.deepEqual(imageIds, Array.from({ length: perPage }, (_, i) => i + 1));
    // Repeat actual uploads as logical references. Every fifth copy is private.
    fixture.prepare(`
      WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<?)
      INSERT INTO images(owner_id,album_id,blob_id,thumb_blob_id,original_name,title,visibility,views,upload_time)
      SELECT i.owner_id,i.album_id,i.blob_id,i.thumb_blob_id,printf('fixture-%d.png',x),
             printf('scene %d',x),CASE WHEN x%5=0 THEN 'private' ELSE 'public' END,x%101,i.upload_time
      FROM seq JOIN images i ON i.id=((x-1)%?)+1
    `).run(records - imageIds.length, imageIds.length);
    fixture.exec(`
      INSERT INTO image_tags(image_id,tag_id)
      SELECT i.id,t.id FROM images i JOIN tags t ON t.owner_id=i.owner_id
      WHERE i.id>24 AND i.id%4=0 AND t.name='night';
      UPDATE albums SET image_count=(SELECT COUNT(*) FROM images WHERE album_id=albums.id);
      UPDATE blobs SET ref_count=(SELECT COUNT(*) FROM images WHERE blob_id=blobs.id)
                                +(SELECT COUNT(*) FROM images WHERE thumb_blob_id=blobs.id);
      UPDATE users SET used_bytes=(SELECT COALESCE(SUM(b.size),0) FROM images i
                                    JOIN blobs b ON b.id=i.blob_id WHERE i.owner_id=users.id);
      COMMIT;
    `);
    const count = sql => fixture.prepare(sql).get().n;
    const live = "FROM images i WHERE i.visibility='public' AND i.deleted_at IS NULL";
    return {
      all: count("SELECT COUNT(*) AS n " + live),
      tagged: count("SELECT COUNT(*) AS n " + live + " AND EXISTS (SELECT 1 FROM image_tags it WHERE it.image_id=i.id)"),
    };
  } finally {
    fixture.close();
  }
}

await withTestSite(async ({ base, db, seedImages }) => {
  const { imageIds } = await seedImages(perPage, "night");
  const total = seedReferences(db, imageIds);
  console.log("SQLite plaza workload", { records, ...total, perPage, iterations });

  async function read(params, expected, round) {
    const url = new URL("/api/v1/plaza", base);
    const query = { sort: "shuffle", page: 1, per_page: perPage, seed: 1794271637 + round * 132791, ...params };
    url.search = new URLSearchParams(query).toString();
    const start = performance.now();
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    assert.equal(res.status, 200);
    const { data, meta } = await res.json();
    const duration = performance.now() - start;
    assert.equal(meta.total, expected);
    assert.equal(data.length, perPage);
    assert.equal(new Set(data.map(item => item.id)).size, perPage);
    for (const item of data) {
      assert.equal(item.visibility, "public");
      assert.ok(!item.owner_uid && !item.original_name);
      if (params.tags) assert.ok(item.tags.includes(params.tags));
    }
    return { duration, ids: data.map(item => item.id) };
  }

  // Identical seeds must give one reproducible sequence across page boundaries.
  const first = await read({ page: 1 }, total.all, 0);
  const page2 = await read({ page: 2 }, total.all, 0);
  assert.deepEqual((await read({ page: 1 }, total.all, 0)).ids, first.ids);
  assert.equal(new Set([...first.ids, ...page2.ids]).size, 2 * perPage);
  assert.notDeepEqual((await read({ page: 1 }, total.all, 17)).ids, first.ids);

  for (const [label, params, count, clients] of [
    ["shuffle-first", {}, total.all, 1],
    ["shuffle-deep", { page: 250 }, total.all, 1],
    ["newest", { sort: "new" }, total.all, 1],
    ["tagged", { tags: "night", tag_mode: "all" }, total.tagged, 1],
    ["shuffle-concurrent", {}, total.all, 4],
  ]) {
    for (let i = 0; i < 3; i++) await read(params, count, i);
    const sample = [];
    const started = performance.now();
    for (let i = 0; i < iterations; i += clients) {
      const rows = await Promise.all(Array.from({ length: clients }, (_, k) => read(params, count, i + k)));
      sample.push(...rows.map(row => row.duration));
    }
    const seconds = (performance.now() - started) / 1000;
    sample.sort((a, b) => a - b);
    const percentile = p => Number(sample[Math.ceil(p * sample.length) - 1].toFixed(1));
    console.log(label, JSON.stringify({
      clients, p50Ms: percentile(0.5), p95Ms: percentile(0.95), requestsPerSecond: +(sample.length / seconds).toFixed(1),
    }));
  }
});
