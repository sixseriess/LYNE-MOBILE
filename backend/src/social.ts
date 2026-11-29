interface SocialEnv { DB: D1Database; AUTH_SECRET: string }
const HEADERS = { "content-type": "application/json; charset=utf-8" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: HEADERS });
const fail = (message: string, status = 400) => json({ error: message }, status);
const uid = () => crypto.randomUUID();
function decode(value: string) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
}
async function hmac(secret: string, value: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}
async function currentUser(request: Request, env: SocialEnv): Promise<string | null> {
  try {
    const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    if (!token || !env.AUTH_SECRET) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const header = JSON.parse(new TextDecoder().decode(decode(parts[0])));
    if (header.alg !== "HS256" || header.typ !== "JWT") return null;
    const expected = await hmac(env.AUTH_SECRET, parts[0] + "." + parts[1]);
    const actual = decode(parts[2]);
    if (expected.length !== actual.length) return null;
    let mismatch = 0;
    for (let i = 0; i < expected.length; i++) mismatch |= expected[i] ^ actual[i];
    if (mismatch) return null;
    const payload = JSON.parse(new TextDecoder().decode(decode(parts[1])));
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.sub !== "string" || !payload.sub || !Number.isInteger(payload.iat) || !Number.isInteger(payload.exp) ||
      payload.iat > now + 60 || payload.exp <= now || payload.exp - payload.iat > 60 * 60 * 24 * 30 + 60) return null;
    return payload.sub;
  } catch { return null; }
}
async function friendPair(env: SocialEnv, a: string, b: string) {
  const low = a < b ? a : b, high = a < b ? b : a;
  return env.DB.prepare("SELECT 1 AS ok FROM friendships WHERE user_low=? AND user_high=?").bind(low, high).first();
}
async function handle(request: Request, env: SocialEnv, path: string, url: URL): Promise<Response | null> {
  if (!path.startsWith("/v1/social/") && path !== "/v1/me/wave-preferences") return null;

  // Public profile pins are intentionally readable without a social login.
  const publicPins = path.match(/^\/v1\/social\/profiles\/([a-zA-Z0-9_]{3,24})\/pins$/);
  if (publicPins && request.method === "GET") {
    const profile = await env.DB.prepare("SELECT id,username FROM users WHERE username_norm=?").bind(publicPins[1].normalize("NFKC").toLowerCase()).first<{id:string;username:string}>();
    if (!profile) return fail("Profile not found.",404);
    const pins = await env.DB.prepare("SELECT p.target_type AS targetType,p.target_id AS targetId,p.position,u.username AS pinnedUsername,u.avatar_key AS pinnedAvatarKey FROM profile_pins p LEFT JOIN users u ON p.target_type='user' AND u.id=p.target_id WHERE p.owner_id=? ORDER BY p.position")
      .bind(profile.id).all<any>();
    return json({ username:profile.username,pins:pins.results.map(p=>({...p,pinnedAvatar:p.pinnedAvatarKey?"/v1/media/"+p.pinnedAvatarKey:""})) });
  }

  const userId = await currentUser(request, env);
  if (!userId) return fail("Sign in to your LYNE account to use social features.", 401);

  if (path === "/v1/me/wave-preferences") {
    const row = await env.DB.prepare("SELECT preferences_json AS preferencesJson FROM users WHERE id=?").bind(userId).first<{ preferencesJson: string | null }>();
    if (!row) return fail("Account not found.", 404);
    let preferences: Record<string, unknown> = {};
    try { const parsed = JSON.parse(row.preferencesJson || "{}"); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) preferences = parsed; } catch {}
    const allowed = ["auto", "familiar_10", "new", "balanced", "your_pace", "fresh_70"];
    if (request.method === "GET") return json({ mode: allowed.includes(String(preferences.myWaveMode)) ? preferences.myWaveMode : "auto" });
    if (request.method !== "PUT") return fail("Method not allowed.", 405);
    const body = await request.json() as { mode?: string };
    if (!body.mode || !allowed.includes(body.mode)) return fail("Choose a valid My Wave mode.");
    preferences.myWaveMode = body.mode;
    await env.DB.prepare("UPDATE users SET preferences_json=? WHERE id=?").bind(JSON.stringify(preferences), userId).run();
    return json({ saved: true, mode: body.mode });
  }

  if (path === "/v1/social/users" && request.method === "GET") {
    const q = (url.searchParams.get("q") || "").trim().slice(0, 40);
    if (q.length < 2) return json({ users: [] });
    const users = await env.DB.prepare("SELECT id,username,avatar_key AS avatarKey FROM users WHERE id<>? AND username LIKE ? ORDER BY username COLLATE NOCASE LIMIT 25")
      .bind(userId, "%" + q.replace(/[%_]/g, "") + "%").all<{ id: string; username: string; avatarKey: string | null }>();
    return json({ users: users.results.map(u => ({ id: u.id, username: u.username, avatar: u.avatarKey ? "/v1/media/" + u.avatarKey : "" })) });
  }

  if (path === "/v1/social/friends" && request.method === "GET") {
    const [friends, incoming, outgoing] = await Promise.all([
      env.DB.prepare("SELECT u.id,u.username,u.avatar_key AS avatarKey FROM friendships f JOIN users u ON u.id=CASE WHEN f.user_low=? THEN f.user_high ELSE f.user_low END WHERE f.user_low=? OR f.user_high=? ORDER BY u.username COLLATE NOCASE")
        .bind(userId,userId,userId).all<{id:string;username:string;avatarKey:string|null}>(),
      env.DB.prepare("SELECT r.id AS requestId,u.id AS userId,u.username,u.avatar_key AS avatarKey,r.created_at AS createdAt FROM friend_requests r JOIN users u ON u.id=r.sender_id WHERE r.recipient_id=? AND r.status='pending' ORDER BY r.created_at DESC").bind(userId).all(),
      env.DB.prepare("SELECT r.id AS requestId,u.id AS userId,u.username,u.avatar_key AS avatarKey,r.created_at AS createdAt FROM friend_requests r JOIN users u ON u.id=r.recipient_id WHERE r.sender_id=? AND r.status='pending' ORDER BY r.created_at DESC").bind(userId).all()
    ]);
    const avatar = (u: any) => ({ ...u, avatar: u.avatarKey ? "/v1/media/" + u.avatarKey : "" });
    return json({ friends: friends.results.map(avatar), incoming: incoming.results.map(avatar), outgoing: outgoing.results.map(avatar) });
  }

  if (path === "/v1/social/friend-requests" && request.method === "POST") {
    const body = await request.json() as { username?: string };
    const username = (body.username || "").trim();
    if (!username || username.length > 24) return fail("Enter a valid username.");
    const target = await env.DB.prepare("SELECT id,username FROM users WHERE username_norm=?").bind(username.normalize("NFKC").toLowerCase()).first<{id:string;username:string}>();
    if (!target) return fail("LYNE user not found.", 404);
    if (target.id === userId) return fail("You cannot send a friend request to yourself.");
    if (await friendPair(env,userId,target.id)) return fail("You are already friends.",409);
    const existing = await env.DB.prepare("SELECT id,status,sender_id AS senderId FROM friend_requests WHERE (sender_id=? AND recipient_id=?) OR (sender_id=? AND recipient_id=?)")
      .bind(userId,target.id,target.id,userId).first<{id:string;status:string;senderId:string}>();
    if (existing?.status === "pending") return fail(existing.senderId === userId ? "Friend request already sent." : "This user has already requested to be your friend.",409);
    const requestId = uid();
    await env.DB.prepare("INSERT INTO friend_requests (id,sender_id,recipient_id,status) VALUES (?,?,?,'pending') ON CONFLICT(sender_id,recipient_id) DO UPDATE SET status='pending',created_at=CURRENT_TIMESTAMP")
      .bind(requestId,userId,target.id).run();
    return json({ sent: true, username: target.username }, 201);
  }

  const requestAction = path.match(/^\/v1\/social\/friend-requests\/([a-f0-9-]+)\/(accept|decline|cancel)$/i);
  if (requestAction && request.method === "POST") {
    const [, requestId, action] = requestAction;
    const row = await env.DB.prepare("SELECT id,sender_id AS senderId,recipient_id AS recipientId,status FROM friend_requests WHERE id=?")
      .bind(requestId).first<{id:string;senderId:string;recipientId:string;status:string}>();
    if (!row) return fail("Friend request not found.",404);
    if (row.status !== "pending") return fail("This friend request is no longer pending.",409);
    if (action === "accept") {
      if (row.recipientId !== userId) return fail("Only the recipient can accept this request.",403);
      const low = row.senderId < row.recipientId ? row.senderId : row.recipientId;
      const high = row.senderId < row.recipientId ? row.recipientId : row.senderId;
      await env.DB.batch([
        env.DB.prepare("UPDATE friend_requests SET status='accepted',updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(requestId),
        env.DB.prepare("INSERT OR IGNORE INTO friendships (user_low,user_high) VALUES (?,?)").bind(low,high)
      ]);
      return json({ accepted: true });
    }
    if (action === "decline" && row.recipientId !== userId) return fail("Only the recipient can decline this request.",403);
    if (action === "cancel" && row.senderId !== userId) return fail("Only the sender can cancel this request.",403);
    await env.DB.prepare("UPDATE friend_requests SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(action === "decline" ? "declined" : "cancelled",requestId).run();
    return json({ updated: true });
  }

  if (path === "/v1/social/pins" && request.method === "GET") {
    const pins = await env.DB.prepare("SELECT p.id,p.target_type AS targetType,p.target_id AS targetId,p.position,p.created_at AS createdAt,u.username AS pinnedUsername FROM profile_pins p LEFT JOIN users u ON p.target_type='user' AND u.id=p.target_id WHERE p.owner_id=? ORDER BY p.position ASC")
      .bind(userId).all();
    return json({ pins: pins.results });
  }
  if (path === "/v1/social/pins" && request.method === "PUT") {
    const body = await request.json() as { pins?: Array<{targetType?: string;targetId?: string}> };
    if (!Array.isArray(body.pins) || body.pins.length > 12) return fail("You can pin up to 12 items to your profile.");
    const seen = new Set<string>();
    const normalizedPins: Array<{type:string;id:string}> = [];
    for (const pin of body.pins) {
      const type = pin?.targetType || "", targetId = (pin?.targetId || "").trim();
      if (!["user","playlist"].includes(type) || !targetId || targetId.length > 128) return fail("Each pin needs a valid user or playlist.");
      const key = type + ":" + targetId;
      if (seen.has(key)) return fail("Duplicate profile pins are not allowed.");
      seen.add(key);
      if (type === "user") {
        const exists = await env.DB.prepare("SELECT id FROM users WHERE id=?").bind(targetId).first();
        if (!exists) return fail("A pinned user could not be found.",404);
      }
      normalizedPins.push({type,id:targetId});
    }
    const statements = [env.DB.prepare("DELETE FROM profile_pins WHERE owner_id=?").bind(userId),
      ...normalizedPins.map((pin,index)=>env.DB.prepare("INSERT INTO profile_pins (id,owner_id,target_type,target_id,position) VALUES (?,?,?,?,?)").bind(uid(),userId,pin.type,pin.id,index))];
    await env.DB.batch(statements);
    return json({ saved: true, pins: normalizedPins.map((pin,position)=>({targetType:pin.type,targetId:pin.id,position})) });
  }


  if (path === "/v1/social/conversations" && request.method === "GET") {
    const rows = await env.DB.prepare(`SELECT c.id,c.updated_at AS updatedAt,u.id AS userId,u.username,u.avatar_key AS avatarKey,
      (SELECT body FROM direct_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS lastMessage,
      (SELECT created_at FROM direct_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS lastMessageAt,
      (SELECT COUNT(*) FROM direct_messages m WHERE m.conversation_id=c.id AND m.sender_id<>? AND m.read_at IS NULL) AS unreadCount
      FROM conversations c JOIN users u ON u.id=CASE WHEN c.user_low=? THEN c.user_high ELSE c.user_low END
      WHERE c.user_low=? OR c.user_high=? ORDER BY COALESCE(lastMessageAt,c.updated_at) DESC`)
      .bind(userId,userId,userId,userId).all<any>();
    return json({ conversations: rows.results.map(r=>({...r,avatar:r.avatarKey?"/v1/media/"+r.avatarKey:""})) });
  }
  if (path === "/v1/social/conversations" && request.method === "POST") {
    const body = await request.json() as { username?: string };
    const username = (body.username || "").trim();
    const target = await env.DB.prepare("SELECT id,username FROM users WHERE username_norm=?").bind(username.normalize("NFKC").toLowerCase()).first<{id:string;username:string}>();
    if (!target) return fail("LYNE user not found.",404);
    if (target.id === userId) return fail("You cannot message yourself.");
    if (!await friendPair(env,userId,target.id)) return fail("You can only message accepted friends.",403);
    const low = userId < target.id ? userId : target.id, high = userId < target.id ? target.id : userId;
    const conversationId = uid();
    await env.DB.prepare("INSERT OR IGNORE INTO conversations (id,user_low,user_high) VALUES (?,?,?)").bind(conversationId,low,high).run();
    const conversation = await env.DB.prepare("SELECT id FROM conversations WHERE user_low=? AND user_high=?").bind(low,high).first<{id:string}>();
    return json({ conversationId:conversation?.id || conversationId, username:target.username },201);
  }
  const messagesRoute = path.match(/^\/v1\/social\/conversations\/([a-f0-9-]+)\/messages$/i);
  if (messagesRoute) {
    const conversationId = messagesRoute[1];
    const conversation = await env.DB.prepare("SELECT id FROM conversations WHERE id=? AND (user_low=? OR user_high=?)").bind(conversationId,userId,userId).first();
    if (!conversation) return fail("Conversation not found.",404);
    if (request.method === "GET") {
      const limit = Math.min(100,Math.max(1,Number(url.searchParams.get("limit") || 50)));
      const rows = await env.DB.prepare("SELECT m.id,m.sender_id AS senderId,u.username AS senderUsername,m.body,m.created_at AS createdAt,m.read_at AS readAt FROM direct_messages m JOIN users u ON u.id=m.sender_id WHERE m.conversation_id=? ORDER BY m.created_at DESC LIMIT ?")
        .bind(conversationId,limit).all();
      await env.DB.prepare("UPDATE direct_messages SET read_at=CURRENT_TIMESTAMP WHERE conversation_id=? AND sender_id<>? AND read_at IS NULL").bind(conversationId,userId).run();
      return json({ messages: rows.results.reverse() });
    }
    if (request.method === "POST") {
      const body = await request.json() as { message?: string };
      const message = (body.message || "").trim();
      if (!message || message.length > 4000) return fail("Messages must be between 1 and 4,000 characters.");
      const messageId = uid();
      await env.DB.batch([
        env.DB.prepare("INSERT INTO direct_messages (id,conversation_id,sender_id,body) VALUES (?,?,?,?)").bind(messageId,conversationId,userId,message),
        env.DB.prepare("UPDATE conversations SET updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(conversationId)
      ]);
      return json({ sent:true,id:messageId },201);
    }
  }
  return fail("Method not allowed.",405);
}
export async function handleSocialRoutes(request: Request, env: SocialEnv, path: string, url: URL): Promise<Response | null> {
  try { return await handle(request,env,path,url); }
  catch (error) {
    if (error instanceof Response) return error;
    console.error("LYNE social API error",error);
    return fail("The LYNE social service could not complete that request.",500);
  }
}
