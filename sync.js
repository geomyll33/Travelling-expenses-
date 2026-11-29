// Sync between devices through a PRIVATE GitHub repository owned by the user.
// Layout in the repo:
//   profile.json                         traveller defaults (name, employee ID, …)
//   trips/<tripId>.json                  { version, trip, files: [meta] }
//   receipts/<tripId>/<fileId>-r<rev>.<ext>   the receipt files themselves
// Conflicts are resolved per trip: the most recently edited copy wins.

import { T } from "./i18n.js";

const API = "https://api.github.com";

export class SyncError extends Error {
  constructor(msg, status) {
    super(msg);
    this.status = status;
  }
}

export class GitHubStore {
  constructor({ owner, repo, token }) {
    Object.assign(this, { owner, repo, token });
  }
  async call(method, url, { body, accept } = {}) {
    let r;
    try {
      r = await fetch(API + url, {
        method,
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: accept || "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new SyncError("offline", 0);
    }
    return r;
  }
  p(path) {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;
  }
  async fail(r, what) {
    let msg = "";
    try {
      msg = (await r.json()).message || "";
    } catch {}
    throw new SyncError(`${what}: ${r.status} ${msg}`.trim(), r.status);
  }
  async list(dir) {
    const r = await this.call("GET", this.p(dir));
    if (r.status === 404) return [];
    if (!r.ok) await this.fail(r, "list " + dir);
    const j = await r.json();
    return Array.isArray(j) ? j : [];
  }
  async getJSON(path) {
    const r = await this.call("GET", this.p(path));
    if (r.status === 404) return null;
    if (!r.ok) await this.fail(r, "read " + path);
    const j = await r.json();
    let text;
    if (j.content) text = b64ToUtf8(j.content);
    else {
      const raw = await this.call("GET", this.p(path), { accept: "application/vnd.github.raw+json" });
      if (!raw.ok) await this.fail(raw, "read " + path);
      text = await raw.text();
    }
    return { data: JSON.parse(text), sha: j.sha };
  }
  async getBlob(path) {
    const r = await this.call("GET", this.p(path), { accept: "application/vnd.github.raw+json" });
    if (r.status === 404) return null;
    if (!r.ok) await this.fail(r, "download " + path);
    return r.blob();
  }
  async put(path, base64, sha, message) {
    const r = await this.call("PUT", this.p(path), { body: { message, content: base64, ...(sha ? { sha } : {}) } });
    if (!r.ok) await this.fail(r, "save " + path);
    return (await r.json()).content.sha;
  }
  async del(path, sha, message) {
    const r = await this.call("DELETE", this.p(path), { body: { message, sha } });
    if (!r.ok && r.status !== 404) await this.fail(r, "delete " + path);
  }
}

// Check a token + repository before saving the connection.
export async function verifyConnection(token, repoInput) {
  const tmp = new GitHubStore({ owner: "", repo: "", token: token.trim() });
  const u = await tmp.call("GET", "/user");
  if (u.status === 401) throw new SyncError(T("GitHub did not accept this key. Check that you copied all of it and that it has not expired."), 401);
  let login = "";
  if (u.ok) login = (await u.json()).login;
  let [owner, repo] = repoInput.includes("/") ? repoInput.trim().split("/") : [login, repoInput.trim()];
  if (!owner) throw new SyncError(T("Enter the repository as owner/name."), 0);
  const r = await tmp.call("GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
  if (r.status === 404 || r.status === 403)
    throw new SyncError(T("Can't reach the repository “{repo}”. Check its name and that the key was given access to it.", { repo: `${owner}/${repo}` }), r.status);
  if (!r.ok) throw new SyncError(T("GitHub error {status}", { status: r.status }), r.status);
  const j = await r.json();
  if (!j.private)
    throw new SyncError(T("“{repo}” is PUBLIC, so your receipts would be visible to anyone. Make it private (repository Settings → General → Danger zone → Change visibility) and try again.", { repo: `${owner}/${repo}` }), 0);
  if (j.permissions && j.permissions.push === false)
    throw new SyncError(T("This key can only read the repository. Give it Contents: “Read and write” permission."), 0);
  return { owner: j.owner.login, repo: j.name, token: token.trim() };
}

/* ---------------- sync engine ---------------- */

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith("_")));
const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "application/pdf": "pdf", "text/plain": "txt", "text/html": "html", "message/rfc822": "eml" };
export const filePath = (tripId, f) => `receipts/${tripId}/${f.id}-r${f.rev || 1}.${EXT[f.type] || "bin"}`;

// ctx: { store, trips(), filesForTrip(id), putFile(f), deleteFile(id), putTrip(t), deleteTripLocal(id),
//        markPushed(t, sha, rev), isBusy(id), tombstones: {list(), remove(id)}, profile: {get(), synced(sha), apply(data, sha)}, blobToBase64 }
export async function runSync(ctx) {
  const { store } = ctx;
  const changed = new Set();
  const removed = new Set();

  await syncProfile(ctx);

  // trips deleted on this device
  for (const id of ctx.tombstones.list()) {
    await deleteRemoteTrip(store, id);
    ctx.tombstones.remove(id);
  }
  const tombs = new Set(ctx.tombstones.list());

  const remote = new Map(
    (await store.list("trips")).filter((e) => e.type === "file" && e.name.endsWith(".json")).map((e) => [e.name.slice(0, -5), e.sha])
  );

  for (const t of [...ctx.trips()]) {
    const rsha = remote.get(t.id);
    remote.delete(t.id);
    const dirty = !t._sha || (t._localRev || 0) !== (t._pushedRev || 0);
    if (!rsha) {
      if (t._sha) {
        // it existed in the repo before, so another device deleted it
        if (ctx.isBusy(t.id)) continue;
        await ctx.deleteTripLocal(t.id);
        removed.add(t.id);
      } else {
        await pushTrip(ctx, t, null);
      }
      continue;
    }
    if (rsha === t._sha) {
      if (dirty) await pushTrip(ctx, t, rsha);
      continue;
    }
    // changed on another device
    const r = await store.getJSON(`trips/${t.id}.json`);
    if (!r) continue;
    if (dirty && (t.updatedAt || "") > (r.data.trip?.updatedAt || "")) {
      await pushTrip(ctx, t, r.sha);
    } else {
      if (ctx.isBusy(t.id)) continue;
      await pullTrip(ctx, r.data, r.sha, t);
      changed.add(t.id);
    }
  }

  // trips created on another device
  for (const [id] of remote) {
    if (tombs.has(id)) continue;
    const r = await store.getJSON(`trips/${id}.json`);
    if (!r?.data?.trip) continue;
    await pullTrip(ctx, r.data, r.sha, null);
    changed.add(id);
  }
  return { changed, removed };
}

async function pushTrip(ctx, t, sha) {
  const { store } = ctx;
  const files = await ctx.filesForTrip(t.id);
  const dir = `receipts/${t.id}`;
  const existing = new Map((await store.list(dir)).map((e) => [e.name, e.sha]));
  const meta = [];
  for (const f of files) {
    const path = filePath(t.id, f);
    const name = path.split("/").pop();
    if (!existing.has(name)) {
      await store.put(path, await ctx.blobToBase64(f.blob), null, `Receipt: ${f.name}`);
      existing.set(name, "new");
    }
    if (f.uploadedRev !== (f.rev || 1)) {
      f.uploadedRev = f.rev || 1;
      await ctx.putFile(f);
    }
    meta.push({ id: f.id, name: f.name, type: f.type, size: f.size, addedAt: f.addedAt, processed: !!f.processed, rev: f.rev || 1, path });
  }
  const rev = t._localRev || 0;
  const body = { version: 1, savedAt: new Date().toISOString(), trip: clean(t), files: meta };
  const newSha = await store.put(`trips/${t.id}.json`, utf8ToB64(JSON.stringify(body, null, 1)), sha, `Trip: ${t.name || t.id}`);
  await ctx.markPushed(t, newSha, rev);
  // remove receipt files that are no longer used (deleted or replaced by an edited version)
  const keep = new Set(meta.map((m) => m.path.split("/").pop()));
  for (const [name, s] of existing) {
    if (!keep.has(name) && s !== "new") await store.del(`${dir}/${name}`, s, "Remove old receipt").catch(() => {});
  }
}

async function pullTrip(ctx, data, sha, localT) {
  const { store } = ctx;
  const t = data.trip;
  const local = new Map((await ctx.filesForTrip(t.id)).map((f) => [f.id, f]));
  let unpushed = false;
  for (const m of data.files || []) {
    const lf = local.get(m.id);
    local.delete(m.id);
    if (lf && (lf.rev || 1) >= m.rev) {
      if ((lf.rev || 1) > m.rev) unpushed = true;
      if (!!lf.processed !== !!m.processed) {
        lf.processed = !!m.processed;
        await ctx.putFile(lf);
      }
      continue;
    }
    const blob = await store.getBlob(m.path);
    if (!blob) continue;
    await ctx.putFile({
      id: m.id, tripId: t.id, name: m.name, type: m.type, size: blob.size,
      blob: new Blob([blob], { type: m.type }), addedAt: m.addedAt, processed: !!m.processed, rev: m.rev, uploadedRev: m.rev,
    });
  }
  for (const lf of local.values()) {
    if (lf.uploadedRev != null) await ctx.deleteFile(lf.id); // deleted on the other device
    else unpushed = true; // added here, not uploaded yet
  }
  const base = localT?._localRev || 0;
  await ctx.putTrip({ ...t, _sha: sha, _pushedRev: base, _localRev: base + (unpushed ? 1 : 0) });
}

async function deleteRemoteTrip(store, id) {
  for (const e of await store.list(`receipts/${id}`)) await store.del(e.path, e.sha, "Remove receipt of deleted trip").catch(() => {});
  const r = await store.call("GET", store.p(`trips/${id}.json`));
  if (r.ok) {
    const j = await r.json();
    await store.del(`trips/${id}.json`, j.sha, "Delete trip");
  }
}

async function syncProfile(ctx) {
  const { store } = ctx;
  const p = ctx.profile.get(); // { data, sha, dirty }
  const r = await store.getJSON("profile.json");
  const push = async (sha) => ctx.profile.synced(await store.put("profile.json", utf8ToB64(JSON.stringify(p.data, null, 1)), sha, "Profile"));
  const localEmpty = !["travelerName", "employeeId", "department", "costCenter", "manager"].some((k) => p.data[k]);
  if (!r) {
    if (!localEmpty) await push(null);
    return;
  }
  if (r.sha === p.sha) {
    if (p.dirty) await push(r.sha);
  } else if (p.dirty && !localEmpty) await push(r.sha); // edited here more recently
  else ctx.profile.apply(r.data, r.sha); // a new device, or changed on another device
}

/* ---------------- base64 helpers ---------------- */

export function utf8ToB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
export function b64ToUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
