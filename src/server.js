/**
 * QQ Music API - 纯 JS 服务端入口 (Koa).
 *
 * 该文件合并自原 TS 项目的:
 *   - web/app.ts (Koa 应用装配)
 *   - web/server.ts (独立服务启动)
 *   - web/_helpers.ts (ok()/fail()/errorHandler)
 *   - web/credentialStore.ts (凭证文件存储)
 *   - web/routes/search.ts, song.ts, user.ts, login.ts (业务路由)
 *
 * 仅保留 API 路由, 移除静态文件 / Web UI / NO_WEB_UI 开关.
 *
 * 环境变量:
 *   PORT             监听端口 (默认 3300)
 *   DEVICE_PATH      设备信息持久化路径 (默认 ./device.json)
 *   CREDENTIAL_PATH  凭证持久化路径 (默认 ./credential.json)
 *   PLATFORM         请求平台: android / desktop / web (默认 android)
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { dirname, isAbsolute, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import Koa from "koa";
import bodyParser from "koa-bodyparser";
import Router from "@koa/router";
import { request as undiciRequest } from "undici";

import { Client } from "./client.js";
import { Platform } from "./versioning.js";
import { Credential } from "./models/credential.js";
import { SearchType } from "./modules/search.js";
import { parseSongFileType } from "./modules/song_filetype.js";
import { QrLoginType } from "./modules/login.js";
import { qrcDecrypt } from "./algorithms/qrc.js";

// ==================== 响应辅助 ====================

/** 统一成功响应 */
function ok(data, meta) {
  return { code: 0, message: "ok", data, ...(meta ? { meta } : {}) };
}

/** 统一失败响应 */
function fail(code, message, data) {
  return { code, message, data };
}

// ==================== 下载文件名辅助 ====================

/** 音质代码首字母 -> 扩展名 (兜底, 优先用直链自身的后缀) */
const EXT_BY_TYPE_PREFIX = {
  M: ".mp3",
  C: ".m4a",
  O: ".ogg",
  F: ".flac",
  A: ".flac",
  Q: ".flac",
  D: ".m4a",
  T: ".m4a",
};
const ALLOWED_AUDIO_EXTS = new Set([".mp3", ".m4a", ".flac", ".ogg", ".wav", ".ape", ".aac"]);

/** 从直链路径推断扩展名 (QQ 音乐 CDN 形如 /M800xxxx.mp3, /C400xxxx.m4a) */
function pickAudioExt(url, typeCode) {
  try {
    const pathname = new URL(url).pathname;
    const m = /\.([a-z0-9]{2,5})$/i.exec(pathname);
    if (m) {
      const ext = `.${m[1].toLowerCase()}`;
      if (ALLOWED_AUDIO_EXTS.has(ext)) return ext;
    }
  } catch {
    // 忽略解析失败, 走兜底
  }
  return EXT_BY_TYPE_PREFIX[String(typeCode ?? "").charAt(0).toUpperCase()] ?? ".mp3";
}

/** Windows/macOS 都不允许的字符统一替换掉, 并限制长度 */
function sanitizeFilename(name) {
  const cleaned = String(name ?? "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "")
    .trim()
    .slice(0, 120);
  return cleaned || "download";
}

/** RFC 5987 形式的内容处置头, 保证中文名不乱码 */
function buildContentDisposition(filename) {
  const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'") || "download";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * 将异步路由抛出的异常统一序列化为 JSON.
 */
async function errorHandler(ctx, next) {  try {
    await next();
  } catch (e) {
    const err = e;
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    ctx.status = status;
    ctx.body = fail(err.code ?? status, err.message || "Internal Server Error", err.data);
    if (status >= 500) {
      console.error("[qqmusic-api]", err);
    }
  }
}

// ==================== 凭证存储 ====================

/**
 * 凭证文件存储.
 * 启动时从文件加载凭证,后续每次更新都原子写入磁盘.
 * 文件格式: JSON, 与 Credential.toJSON() 输出一致.
 */
class CredentialStore {
  constructor(options = {}) {
    this._path = options.path
      ? isAbsolute(options.path)
        ? options.path
        : resolve(options.path)
      : resolve("./credential.json");
    this._credential = this._load();
    this._writeQueue = Promise.resolve();
  }

  /** 当前凭证的引用(外部修改不会自动落盘, 请使用 replace) */
  get credential() {
    return this._credential;
  }

  /** 凭证文件路径 */
  get path() {
    return this._path;
  }

  /** 替换当前凭证并原子写入文件 */
  async replace(credential) {
    const next = credential instanceof Credential ? credential : new Credential(credential);
    this._credential = next;
    await this._persist();
    return next;
  }

  /** 与现有凭证合并并写入 */
  async merge(patch) {
    const merged = new Credential({ ...this._credential.toJSON(), ...patch });
    this._credential = merged;
    await this._persist();
    return merged;
  }

  /** 清空凭证 (仅清除 musickey/musicid, 保留 device) */
  async clear() {
    this._credential = new Credential();
    await this._persist();
  }

  /** 返回脱敏后的凭证(用于前端展示,隐藏 musickey/openid 等敏感字段) */
  toSafeJSON(includeSensitive = false) {
    const raw = this._credential.toJSON();
    if (includeSensitive) return raw;
    const safe = {};
    for (const [k, v] of Object.entries(raw)) {
      if (this._isSensitive(k)) {
        safe[k] = v ? "***" : "";
      } else {
        safe[k] = v;
      }
    }
    return safe;
  }

  _isSensitive(key) {
    return [
      "musickey",
      "openid",
      "unionid",
      "accessToken",
      "refreshToken",
      "refreshKey",
      "encryptUin",
    ].includes(key);
  }

  _load() {
    if (!existsSync(this._path)) return new Credential();
    try {
      const raw = JSON.parse(readFileSync(this._path, "utf-8"));
      return new Credential(raw);
    } catch {
      return new Credential();
    }
  }

  async _persist() {
    // 串行化写操作, 避免并发覆盖
    this._writeQueue = this._writeQueue.then(() => this._doWrite());
    await this._writeQueue;
  }

  _doWrite() {
    return new Promise((resolve, reject) => {
      try {
        const dir = dirname(this._path);
        if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
        const tmp = `${this._path}.tmp`;
        const json = JSON.stringify(this._credential.toJSON(), null, 2);
        writeFileSync(tmp, json, "utf-8");
        renameSync(tmp, this._path);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  }
}

// ==================== 路由: /search ====================

function searchRouter(client) {
  const router = new Router({ prefix: "/search" });

  router.get("/hotkey", async (ctx) => {
    ctx.body = ok(await client.search.getHotkey());
  });

  router.get("/complete", async (ctx) => {
    const keyword = String(ctx.query.keyword ?? "");
    if (!keyword) ctx.throw(400, "keyword 必填");
    ctx.body = ok(await client.search.complete(keyword));
  });

  router.get("/quick", async (ctx) => {
    const keyword = String(ctx.query.keyword ?? "");
    if (!keyword) ctx.throw(400, "keyword 必填");
    ctx.body = ok(await client.search.quickSearch(keyword));
  });

  router.post("/general", async (ctx) => {
    const body = ctx.request.body ?? {};
    const { keyword, page, num, searchid, pageStart, highlight } = body;
    if (!keyword) ctx.throw(400, "keyword 必填");
    ctx.body = ok(
      await client.search.generalSearch(
        keyword,
        page ?? 1,
        num ?? 15,
        searchid ?? null,
        pageStart ?? null,
        highlight ?? true,
      ),
    );
  });

  router.post("/byType", async (ctx) => {
    const body = ctx.request.body ?? {};
    const { keyword, type, num, page, searchid, highlight } = body;
    if (!keyword) ctx.throw(400, "keyword 必填");
    ctx.body = ok(
      await client.search.searchByType(
        keyword,
        type ?? SearchType.SONG,
        num ?? 10,
        page ?? 1,
        searchid ?? null,
        highlight ?? true,
      ),
    );
  });

  return router;
}

// ==================== 路由: /song ====================

function songRouter(client) {
  const router = new Router({ prefix: "/song" });

  router.get("/detail", async (ctx) => {
    const mids = String(ctx.query.mids ?? "").split(",").filter(Boolean);
    if (mids.length === 0) ctx.throw(400, "mids 必填");
    ctx.body = ok(await client.song.getDetail(mids));
  });

  router.get("/urls", async (ctx) => {
    const mids = String(ctx.query.mids ?? "").split(",").filter(Boolean);
    if (mids.length === 0) ctx.throw(400, "mids 必填");
    const typeStr = String(ctx.query.type ?? "MP3_128");
    const fileType = parseSongFileType(typeStr) ?? typeStr;
    ctx.body = ok(await client.song.getPlayUrls(mids, fileType));
  });

  /**
   * 下载: 以 "歌名 - 歌手名" 作为默认文件名回传音频流.
   * 直链属于跨域 CDN 资源, 浏览器会忽略 <a download> 指定的文件名,
   * 因此这里做一层代理并用 Content-Disposition 指定文件名.
   */
  router.get("/download", async (ctx) => {
    const mid = String(ctx.query.mid ?? "");
    const typeStr = String(ctx.query.type ?? "M500");
    if (!mid) ctx.throw(400, "mid 必填");
    const fileType = parseSongFileType(typeStr) ?? typeStr;

    const [urls, detail] = await Promise.all([
      client.song.getPlayUrls([mid], fileType),
      Promise.resolve(client.song.getDetail([mid])).catch(() => null),
    ]);
    const info = urls?.[mid];
    if (!info?.url) ctx.throw(404, info?.error || "无可用直链");

    const track = detail?.tracks?.[0];
    const title = track?.name ?? "";
    const artist = (Array.isArray(track?.singer) ? track.singer : [])
      .map((s) => s?.name)
      .filter(Boolean)
      .join("、");
    const base = [title, artist].filter(Boolean).join(" - ") || mid;
    const filename = sanitizeFilename(base) + pickAudioExt(info.url, typeStr);

    const upstream = await undiciRequest(info.url, {
      method: "GET",
      headers: { "User-Agent": ctx.get("User-Agent") || "Mozilla/5.0" },
      maxRedirections: 5,
      bodyTimeout: 120_000,
      headersTimeout: 30_000,
    });
    if (upstream.statusCode >= 400) {
      ctx.throw(502, `音频源返回 HTTP ${upstream.statusCode}`);
    }
    const contentType = String(upstream.headers["content-type"] || "");
    if (contentType.includes("text/html") || contentType.includes("json")) {
      ctx.throw(502, `音频源返回了异常内容 (${contentType})`);
    }
    ctx.set("Content-Type", contentType || "application/octet-stream");
    if (upstream.headers["content-length"]) {
      ctx.set("Content-Length", String(upstream.headers["content-length"]));
    }
    ctx.set("Content-Disposition", buildContentDisposition(filename));
    // undici v6 的 body 是 Node 流(BodyReadable), 老版本才是 Web ReadableStream
    ctx.body =
      typeof upstream.body?.pipe === "function" ? upstream.body : Readable.fromWeb(upstream.body);
  });

  router.get("/lyric", async (ctx) => {
    const mid = String(ctx.query.mid ?? "");
    if (!mid) ctx.throw(400, "mid 必填");
    const wantDecode = String(ctx.query.decode ?? "1") !== "0";
    const data = await client.song.getLyrics(mid, { trans: true, roma: false, qrc: true });
    const out = { raw: data };
    if (wantDecode) {
      try {
        if (data.crypt === 1) {
          if (data.lyric) out.lyric = qrcDecrypt(data.lyric);
          if (data.trans) out.trans = qrcDecrypt(data.trans);
          if (data.roma) out.roma = qrcDecrypt(data.roma);
        } else {
          // 后端未加密, 直接透传
          out.lyric = data.lyric ?? "";
          out.trans = data.trans ?? "";
          out.roma = data.roma ?? "";
        }
      } catch (e) {
        out.decodeError = `QRC 解密失败: ${e.message}`;
      }
    }
    ctx.body = ok(out);
  });

  router.get("/similar", async (ctx) => {
    const songid = ctx.query.songid ?? ctx.query.id;
    if (!songid) ctx.throw(400, "songid 必填 (数字歌曲 ID)");
    const data = await client.song.getSimilar(String(songid));
    // 展开: 把 [group.songs[].track] 展平成一维数组
    const list = [];
    for (const group of data?.vecSongNew ?? []) {
      for (const entry of group.songs ?? []) {
        if (entry?.track) list.push(entry.track);
      }
    }
    ctx.body = ok({ list, groups: data?.vecSongNew ?? [] });
  });

  router.get("/relatedSonglist", async (ctx) => {
    const mid = String(ctx.query.mid ?? "");
    if (!mid) ctx.throw(400, "mid 必填");
    ctx.body = ok(await client.song.getRelatedSonglist(mid));
  });

  return router;
}

// ==================== 路由: /user ====================

function userRouter(client) {
  const router = new Router({ prefix: "/user" });

  router.get("/self", async (ctx) => {
    ctx.body = ok(await client.user.getSelfInfo());
  });

  router.get("/info", async (ctx) => {
    const uin = String(ctx.query.uin ?? "");
    if (!uin) ctx.throw(400, "uin 必填");
    ctx.body = ok(await client.user.getUserInfo(uin));
  });

  router.get("/songlist", async (ctx) => {
    const uin = String(ctx.query.uin ?? "");
    if (!uin) ctx.throw(400, "uin 必填");
    const page = Number(ctx.query.page ?? 1);
    const num = Number(ctx.query.num ?? 30);
    ctx.body = ok(await client.user.getUserSonglist(uin, page, num));
  });

  router.get("/follows", async (ctx) => {
    const uin = String(ctx.query.uin ?? "");
    if (!uin) ctx.throw(400, "uin 必填");
    const page = Number(ctx.query.page ?? 1);
    const num = Number(ctx.query.num ?? 30);
    ctx.body = ok(await client.user.getUserFollows(uin, page, num));
  });

  router.get("/fans", async (ctx) => {
    const uin = String(ctx.query.uin ?? "");
    if (!uin) ctx.throw(400, "uin 必填");
    const page = Number(ctx.query.page ?? 1);
    const num = Number(ctx.query.num ?? 30);
    ctx.body = ok(await client.user.getUserFans(uin, page, num));
  });

  router.post("/follow", async (ctx) => {
    const body = ctx.request.body ?? {};
    const uin = String(body.uin ?? "");
    const follow = Boolean(body.follow ?? true);
    if (!uin) ctx.throw(400, "uin 必填");
    ctx.body = ok(await client.user.follow(uin, follow));
  });

  return router;
}

// ==================== 路由: /login ====================

function loginRouter(client, store) {
  const router = new Router({ prefix: "/login" });

  /** 同步内存凭证与 store (启动时已加载, 这里只保证运行时一致) */
  const syncClient = () => {
    client.credential = store.credential;
  };

  router.get("/status", async (ctx) => {
    const expired = store.credential.musickey
      ? await client.login.checkExpired(store.credential)
      : false;
    ctx.body = ok({
      loggedIn: store.credential.isLoggedIn(),
      expired,
      musicid: store.credential.musicid || null,
      file: store.path,
    });
  });

  router.get("/credential", async (ctx) => {
    const includeSensitive = String(ctx.query.raw ?? "") === "1";
    ctx.body = ok({
      credential: store.toSafeJSON(includeSensitive),
      file: store.path,
    });
  });

  router.put("/credential", async (ctx) => {
    const body = ctx.request.body ?? {};
    const saved = await store.replace(body);
    syncClient();
    ctx.body = ok(saved.toJSON());
  });

  router.delete("/credential", async (ctx) => {
    await store.clear();
    syncClient();
    ctx.body = ok({ ok: true });
  });

  router.post("/refresh", async (ctx) => {
    const newCred = await client.login.refreshCredential(store.credential);
    await store.replace(newCred);
    syncClient();
    ctx.body = ok(newCred.toJSON());
  });

  router.post("/logout", async (ctx) => {
    try {
      await client.login.logout(store.credential);
    } catch {
      // 即使服务端登出失败也允许本地清空
    }
    await store.clear();
    syncClient();
    ctx.body = ok({ ok: true });
  });

  router.post("/qrcode", async (ctx) => {
    const body = ctx.request.body ?? {};
    const typeStr = String(body.type ?? "qq");
    const type = typeStr === "wx" ? QrLoginType.WX : typeStr === "mobile" ? QrLoginType.MOBILE : QrLoginType.QQ;
    const qr = await client.login.getQrcode(type);
    ctx.body = ok({
      type: qr.type,
      mime: qr.mime,
      identifier: qr.identifier,
      // 返回 base64 便于前端展示
      data: qr.data.toString("base64"),
    });
  });

  router.post("/checkQrcode", async (ctx) => {
    const body = ctx.request.body ?? {};
    const identifier = String(body.identifier ?? "");
    const type = String(body.type ?? "qq");
    if (!identifier) ctx.throw(400, "identifier 必填");
    const result = await client.login.checkQrcode({
      identifier,
      type: type === "wx" ? QrLoginType.WX : QrLoginType.QQ,
      data: Buffer.alloc(0),
      mime: "",
    });
    let saved = null;
    if (result.credential) {
      await store.replace(result.credential);
      syncClient();
      saved = result.credential.toJSON();
    }
    ctx.body = ok({
      event: result.event,
      credential: saved,
    });
  });

  router.post("/sendAuthcode", async (ctx) => {
    const body = ctx.request.body ?? {};
    const phone = body.phone;
    const countryCode = Number(body.countryCode ?? 86);
    if (phone === undefined) ctx.throw(400, "phone 必填");
    ctx.body = ok(await client.login.sendAuthcode(phone, countryCode));
  });

  router.post("/phone", async (ctx) => {
    const body = ctx.request.body ?? {};
    const phone = body.phone;
    const code = String(body.code ?? "");
    if (phone === undefined || !code) ctx.throw(400, "phone 和 code 必填");
    const cred = await client.login.phoneAuthorize(phone, code);
    await store.replace(cred);
    syncClient();
    ctx.body = ok(cred.toJSON());
  });

  return router;
}

// ==================== 应用装配 ====================

function createApp(options = {}) {
  const devicePath = options.devicePath;
  const credentialPath = options.credentialPath;

  // 1. 创建凭证存储, 优先于 Client 初始化(让 Client 直接持有 store 内的凭证)
  const store = new CredentialStore({ path: credentialPath });

  // 2. 创建 Client, 用 store 中的凭证进行初始化
  const client = new Client({
    platform: options.platform ?? Platform.ANDROID,
    devicePath,
    credential: store.credential.toJSON(),
  });

  const app = new Koa();
  app.use(errorHandler);
  app.use(bodyParser({ jsonLimit: "1mb" }));

  // 3. 健康检查 + 首页
  const root = new Router();
  root.get("/health", (ctx) => {
    ctx.body = ok({
      status: "ok",
      time: new Date().toISOString(),
      loggedIn: store.credential.isLoggedIn(),
      musicid: store.credential.musicid || null,
    });
  });

  // 首页: 读取 src/public/index.html 并返回
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const PUBLIC_DIR = join(__dirname, "public");
  const INDEX_HTML_PATH = join(PUBLIC_DIR, "index.html");
  const LOGIN_HTML_PATH = join(PUBLIC_DIR, "login.html");
  let indexHtmlCache = null;
  let loginHtmlCache = null;
  root.get("/", (ctx) => {
    ctx.type = "text/html; charset=utf-8";
    if (!indexHtmlCache) {
      indexHtmlCache = existsSync(INDEX_HTML_PATH)
        ? readFileSync(INDEX_HTML_PATH, "utf-8")
        : "<h1>QQ Music API</h1><p>index.html not found at " + INDEX_HTML_PATH + "</p>";
    }
    ctx.body = indexHtmlCache;
  });
  root.get("/login", (ctx) => {
    ctx.type = "text/html; charset=utf-8";
    if (!loginHtmlCache) {
      loginHtmlCache = existsSync(LOGIN_HTML_PATH)
        ? readFileSync(LOGIN_HTML_PATH, "utf-8")
        : "<h1>QQ Music Login</h1><p>login.html not found at " + LOGIN_HTML_PATH + "</p>";
    }
    ctx.body = loginHtmlCache;
  });
  app.use(root.routes());

  // 4. 业务路由
  app.use(searchRouter(client).routes());
  app.use(songRouter(client).routes());
  app.use(userRouter(client).routes());
  app.use(loginRouter(client, store).routes());

  return Object.assign(app, { client, store });
}

// ==================== 启动入口 ====================

const PORT = Number(process.env.PORT ?? 3300);
const DEVICE_PATH = process.env.DEVICE_PATH ?? "./device.json";
const CREDENTIAL_PATH = process.env.CREDENTIAL_PATH ?? "./credential.json";
const PLATFORM_STR = process.env.PLATFORM ?? "android";
const PLATFORM =
  PLATFORM_STR === "desktop" ? Platform.DESKTOP :
  PLATFORM_STR === "web" ? Platform.WEB :
  Platform.ANDROID;

const app = createApp({
  devicePath: DEVICE_PATH,
  credentialPath: CREDENTIAL_PATH,
  platform: PLATFORM,
});

app.listen(PORT, () => {
  console.log(`[qqmusic-api] listening on http://localhost:${PORT}`);
  console.log(`[qqmusic-api] device path     : ${DEVICE_PATH}`);
  console.log(`[qqmusic-api] credential path : ${CREDENTIAL_PATH}`);
  console.log(`[qqmusic-api] platform        : ${PLATFORM}`);
});
