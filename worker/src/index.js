const encoder = new TextEncoder();
const decoder = new TextDecoder();
const PASSWORD_ITERATIONS = 100000; // Cloudflare Workers rejects PBKDF2 deriveBits counts above 100,000.
const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // Keep a normal browser session signed in for seven days.
const APP_CODE_TTL_SECONDS = 120;
const MAX_DOCUMENT_BYTES = 7 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["application/pdf", "image/png", "image/jpeg"]);

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const headers = corsHeaders(origin, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    try {
      if (!isOriginAllowed(origin, env)) return json({ error: "ORIGIN_NOT_ALLOWED", message: "This origin is not permitted." }, 403, headers);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/api/health") {
        let databaseReady = false, browserSecurityReady = false;
        if (env.DB) {
          try {
            const tableCheck = await env.DB.prepare(
              "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('users','verification_submissions','payment_sessions','wallets','wallet_transactions','topup_requests','service_orders','imei_lookup_requests','ios_support_rules','support_tickets','support_messages','admin_bootstrap_tokens','auth_browser_challenges','auth_security_events','site_controls')"
            ).all();
            const names = new Set((tableCheck.results || []).map((row) => row.name));
            databaseReady = ["users","verification_submissions","payment_sessions","wallets","wallet_transactions","topup_requests","service_orders","imei_lookup_requests","ios_support_rules","support_tickets","support_messages","admin_bootstrap_tokens"].every((name) => names.has(name));
            browserSecurityReady = ["auth_browser_challenges","auth_security_events","site_controls"].every((name) => names.has(name));
          } catch (_) { databaseReady = false; }
        }
        const cloudinaryReady = cloudinaryConfigured(env);
        const authReady = typeof env.JWT_SECRET === "string" && env.JWT_SECRET.length >= 32;
        const adminReady = Boolean(env.ADMIN_EMAILS && env.ADMIN_EMAILS.trim());
        const deviceEncryptionReady = typeof env.DEVICE_DATA_ENCRYPTION_KEY === "string" && env.DEVICE_DATA_ENCRYPTION_KEY.length >= 32;
        // Account authentication requires the browser-security schema; private document storage is separately reported.
        const ready = databaseReady && browserSecurityReady && authReady && adminReady && deviceEncryptionReady;
        return json({
          ok: ready, service: "414unlock-api", version: "member-management-v1",
          checks: {
            database: databaseReady, browserSecurity: browserSecurityReady, privateDocuments: cloudinaryReady, authentication: authReady,
            adminAccess: adminReady, deviceEncryption: deviceEncryptionReady
          }
        }, ready ? 200 : 503, headers);
      }
      const siteControls = await readSiteControls(env);
      if (path !== "/api/app/update" && path !== "/api/public/unlock-status" && siteControls.geoRestriction && !isSupportedCountry(request)) {
        if (env.DB && env.JWT_SECRET) { try { await recordSecurityEvent(env, await requestIdentity(request, env), "country_gate", "blocked", "unsupported_country", ""); } catch (_) {} }
        return countryNotSupported(headers);
      }
      if (siteControls.serviceMode && !path.startsWith("/api/admin/") && !["/api/access/check","/api/health","/api/app/update","/api/public/unlock-status","/api/auth/browser-challenge","/api/auth/login","/api/auth/me"].includes(path)) {
        return json({error:"SERVICE_MODE",message:siteControls.serviceMessage,returnAt:siteControls.returnAt},503,headers);
      }
      if (path === "/api/auth/signup" && !siteControls.signupEnabled) return json({error:"SIGNUP_PAUSED",message:"New registrations are temporarily unavailable."},503,headers);
      if (path === "/api/auth/login" && !siteControls.loginEnabled) return json({error:"LOGIN_PAUSED",message:"Sign-in is temporarily unavailable."},503,headers);
      if (path === "/api/wallet/topups" && !siteControls.paymentsEnabled) return json({error:"PAYMENTS_PAUSED",message:"Payments are temporarily unavailable."},503,headers);
      if ((path === "/api/orders" || path === "/api/imei/check") && !siteControls.newOrdersEnabled) return json({error:"ORDERS_PAUSED",message:"New service requests are temporarily unavailable."},503,headers);
      if (path === "/api/support/tickets" && request.method === "POST" && !siteControls.supportEnabled) return json({error:"SUPPORT_PAUSED",message:"The support inbox is temporarily unavailable."},503,headers);
      if (request.method === "GET" && path === "/api/access/check") {
        return json({ok:true,supported:true,serviceMode:siteControls.serviceMode,serviceMessage:siteControls.serviceMessage,returnAt:siteControls.returnAt,controls:siteControls.publicControls},200,headers);
      }
      if (request.method === "GET" && path === "/api/app/update") return getAppUpdate(request, siteControls, headers);
      if (!env.DB) return json({ error: "SERVICE_NOT_CONFIGURED", message: "The account database is not configured." }, 503, headers);
      if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) return json({ error: "SERVICE_NOT_CONFIGURED", message: "The account service is not fully configured." }, 503, headers);
      if (request.method === "POST" && path === "/api/admin/bootstrap") return await bootstrapFirstAdmin(request, env, headers);
      if (request.method === "POST" && path === "/api/auth/browser-challenge") return await beginBrowserChallenge(request, env, headers);
      if (request.method === "POST" && path === "/api/auth/signup") return await signup(request, env, headers);
      if (request.method === "POST" && path === "/api/auth/login") return await login(request, env, headers);
      if (request.method === "GET" && path === "/api/auth/me") return await getMe(request, env, headers);
      if (request.method === "POST" && path === "/api/auth/app-code") return await createAppCode(request, env, headers);
      if (request.method === "POST" && path === "/api/auth/redeem-app-code") return await redeemAppCode(request, env, headers);
      if (request.method === "GET" && path === "/api/wallet/overview") return await walletOverview(request, env, headers);
      if (request.method === "POST" && path === "/api/wallet/gift-cards/redeem") return await redeemGiftCard(request, env, headers);
      if (request.method === "POST" && path === "/api/wallet/topups") return await createTopupRequest(request, env, headers);
      const submitTopupMatch = path.match(/^\/api\/wallet\/topups\/([a-f0-9]{32})\/submit-reference$/i);
      if (request.method === "POST" && submitTopupMatch) return await submitTopupReference(request, env, headers, submitTopupMatch[1]);
      if (request.method === "POST" && path === "/api/imei/check") return await checkImeiLookup(request, env, headers);
      if (request.method === "POST" && path === "/api/orders") return await createServiceOrder(request, env, headers);
      if (request.method === "GET" && path === "/api/support/tickets") return await listMySupportTickets(request, env, headers);
      if (request.method === "POST" && path === "/api/support/tickets") return await createSupportTicket(request, env, headers);
      const supportMessagesMatch = path.match(/^\/api\/support\/tickets\/([a-f0-9]{32})\/messages$/i);
      if (request.method === "GET" && supportMessagesMatch) return await getSupportTicketMessages(request, env, headers, supportMessagesMatch[1]);
      if (request.method === "POST" && supportMessagesMatch) return await postSupportTicketMessage(request, env, headers, supportMessagesMatch[1]);
      if (request.method === "GET" && path === "/api/admin/support/tickets") return await listAdminSupportTickets(request, env, headers);
      const adminSupportStatusMatch = path.match(/^\/api\/admin\/support\/tickets\/([a-f0-9]{32})\/status$/i);
      if (request.method === "POST" && adminSupportStatusMatch) return await updateAdminSupportTicketStatus(request, env, headers, adminSupportStatusMatch[1]);
      if (request.method === "POST" && path === "/api/admin/tracking/diagnosis") return await updateTrackingDiagnosis(request, env, headers);
      if (request.method === "GET" && path === "/api/admin/queue") return await adminQueue(request, env, headers);
      if (request.method === "GET" && path === "/api/admin/users") return await listAdminUsers(request, env, headers);
      const adminUserDetailMatch = path.match(/^\/api\/admin\/users\/([a-f0-9]{32})$/i);
      if (request.method === "GET" && adminUserDetailMatch) return await getAdminUserDetails(request, env, headers, adminUserDetailMatch[1]);
      const adminUserProfileMatch = path.match(/^\/api\/admin\/users\/([a-f0-9]{32})\/profile$/i);
      if (request.method === "POST" && adminUserProfileMatch) return await updateAdminUserProfile(request, env, headers, adminUserProfileMatch[1]);
      const adminUserDeleteMatch = path.match(/^\/api\/admin\/users\/([a-f0-9]{32})\/delete$/i);
      if (request.method === "POST" && adminUserDeleteMatch) return await deleteAdminUser(request, env, headers, adminUserDeleteMatch[1]);
      const adminUserRestoreMatch = path.match(/^\/api\/admin\/users\/([a-f0-9]{32})\/restore$/i);
      if (request.method === "POST" && adminUserRestoreMatch) return await restoreAdminUser(request, env, headers, adminUserRestoreMatch[1]);
      const adminUserPasswordMatch = path.match(/^\/api\/admin\/users\/([a-f0-9]{32})\/password$/i);
      if (request.method === "POST" && adminUserPasswordMatch) return await setAdminUserPassword(request, env, headers, adminUserPasswordMatch[1]);
      if (request.method === "GET" && path === "/api/admin/security/events") return await listAdminSecurityEvents(request, env, headers);
      if (request.method === "GET" && path === "/api/admin/storage/check") return await checkCloudinaryStorage(request, env, headers);
      if (request.method === "GET" && path === "/api/admin/site-controls") return await getAdminSiteControls(request, env, headers);
      if (request.method === "POST" && path === "/api/admin/site-controls") return await saveAdminSiteControls(request, env, headers);
      const adminUserWalletMatch = path.match(/^\/api\/admin\/users\/([a-f0-9]{32})\/wallet-adjustment$/i);
      if (request.method === "POST" && adminUserWalletMatch) return await adjustAdminUserWallet(request, env, headers, adminUserWalletMatch[1]);
      const adminUserStatusMatch = path.match(/^\/api\/admin\/users\/([a-f0-9]{32})\/status$/i);
      if (request.method === "POST" && adminUserStatusMatch) return await updateAdminUserStatus(request, env, headers, adminUserStatusMatch[1]);
      const adminTopupMatch = path.match(/^\/api\/admin\/topups\/([a-f0-9]{32})\/review$/i);
      if (request.method === "POST" && adminTopupMatch) return await reviewTopup(request, env, headers, adminTopupMatch[1]);
      const adminOrderMatch = path.match(/^\/api\/admin\/orders\/([a-f0-9]{32})\/status$/i);
      if (request.method === "POST" && adminOrderMatch) return await updateServiceOrderStatus(request, env, headers, adminOrderMatch[1]);
      if (request.method === "POST" && path === "/api/public/unlock-status") return await getPublicUnlockStatus(request, env, headers);
      if (request.method === "POST" && path === "/api/payments/session") return await createPaymentSession(request, env, headers);
      if (request.method === "GET" && path === "/api/payments/session") return await getPaymentSession(request, env, headers, new URL(request.url));
      if (request.method === "GET" && path === "/api/payments/status") return await getPaymentStatus(request, env, headers, new URL(request.url));
      if (request.method === "GET" && path === "/api/payments/check-device") return await checkDevicePayment(request, env, headers, new URL(request.url));
      if (request.method === "GET" && path === "/api/compatibility/ios") return await checkIosCompatibility(env, headers, new URL(request.url));
      if (request.method === "GET" && path === "/api/admin/ios-support/rules") return await listIosSupportRules(request, env, headers);
      if (request.method === "POST" && path === "/api/admin/ios-support/rules") return await saveIosSupportRule(request, env, headers);
      if (request.method === "POST" && path === "/api/payments/validate-device") return await validatePaymentDevice(request, env, headers);
      if (request.method === "POST" && path === "/api/payments/verify-code") return await verifyPaymentCode(request, env, headers);
      if (request.method === "GET" && path === "/api/verification/status") return await verificationStatus(request, env, headers);
      if (request.method === "POST" && path === "/api/verification/submit") return await submitVerification(request, env, headers);
      if (request.method === "GET" && path === "/api/admin/submissions") return await listSubmissions(request, env, headers);
      const documentMatch = path.match(/^\/api\/admin\/submissions\/([a-f0-9-]+)\/document$/i);
      if (request.method === "GET" && documentMatch) return await getSubmissionDocument(request, env, headers, documentMatch[1]);
      const reviewMatch = path.match(/^\/api\/admin\/submissions\/([a-f0-9-]+)\/review$/i);
      if (request.method === "POST" && reviewMatch) return await reviewSubmission(request, env, headers, reviewMatch[1]);
      return json({ error: "NOT_FOUND", message: "Endpoint not found." }, 404, headers);
    } catch (error) {
      if (error instanceof ApiError) return json({ error: error.code, message: error.publicMessage }, error.status, headers);
      console.error("414Unlock API request failed:", safeErrorCode(error));
      return json({ error: "INTERNAL_ERROR", message: "The request could not be completed. Please try again." }, 500, headers);
    }
  }
};


const DEFAULT_SITE_CONTROLS = Object.freeze({
  serviceMode:false, serviceMessage:"We're carrying out scheduled maintenance. Please check back shortly.",
  returnAt:0, geoRestriction:true, signupEnabled:true, loginEnabled:true,
  paymentsEnabled:true, supportEnabled:true, newOrdersEnabled:true,
  appLatestVersion:"1.0.1", appMinimumVersion:"1.0.0",
  appReleaseUrl:"https://github.com/squashberry/414unlock-site/releases/latest/download/414Unlock_Setup.exe",
  appReleaseNotes:"414Unlock v1.0.1: Enhanced activation-locked iPhone detection, full device details, order verification, and production website integration.",
  appForceUpdate:false, appPublishedAt:1794435600
});
async function readSiteControls(env) {
  const out={...DEFAULT_SITE_CONTROLS};
  if(!env.DB)return {...out,publicControls:{geoRestriction:out.geoRestriction}};
  try {
    const rows=await env.DB.prepare("SELECT control_key,control_value FROM site_controls").all();
    for(const row of rows.results||[]){
      const k=row.control_key,v=row.control_value;
      if(k==="serviceMode"||k==="geoRestriction"||k==="signupEnabled"||k==="loginEnabled"||k==="paymentsEnabled"||k==="supportEnabled"||k==="newOrdersEnabled"||k==="appForceUpdate")out[k]=v==="true";
      else if(k==="returnAt"||k==="appPublishedAt")out[k]=Math.max(0,Number(v)||0);
      else if(k==="serviceMessage")out.serviceMessage=String(v).slice(0,500);
      else if(k==="appLatestVersion"||k==="appMinimumVersion") { if(isValidAppVersion(v))out[k]=String(v); }
      else if(k==="appReleaseUrl") { if(isHttpsUrl(v))out[k]=String(v).slice(0,500); }
      else if(k==="appReleaseNotes")out[k]=String(v).slice(0,4000);
    }
  } catch(_) {}
  out.publicControls={geoRestriction:out.geoRestriction,signupEnabled:out.signupEnabled,loginEnabled:out.loginEnabled,paymentsEnabled:out.paymentsEnabled,supportEnabled:out.supportEnabled,newOrdersEnabled:out.newOrdersEnabled};
  return out;
}
async function getAdminSiteControls(request,env,headers){
  try{await requireAdmin(request,env);const c=await readSiteControls(env);return json({ok:true,controls:c},200,headers);}
  catch(error){throwOrReturn(error,headers);}
}
async function saveAdminSiteControls(request,env,headers){
  try{
    const admin=await requireAdmin(request,env),body=await readJson(request),now=Math.floor(Date.now()/1000);
    const boolKeys=["serviceMode","geoRestriction","signupEnabled","loginEnabled","paymentsEnabled","supportEnabled","newOrdersEnabled","appForceUpdate"];
    const values={};
    for(const k of boolKeys)if(typeof body[k]==="boolean")values[k]=String(body[k]);
    if(typeof body.serviceMessage==="string")values.serviceMessage=body.serviceMessage.trim().slice(0,500)||DEFAULT_SITE_CONTROLS.serviceMessage;
    if(body.appLatestVersion!==undefined){if(!isValidAppVersion(body.appLatestVersion))throw new ApiError(400,"INVALID_APP_VERSION","Enter the latest app version as major.minor.patch, for example 1.2.3.");values.appLatestVersion=String(body.appLatestVersion).trim();values.appPublishedAt=String(now);}
    if(body.appMinimumVersion!==undefined){if(!isValidAppVersion(body.appMinimumVersion))throw new ApiError(400,"INVALID_APP_VERSION","Enter the minimum supported version as major.minor.patch, for example 1.0.0.");values.appMinimumVersion=String(body.appMinimumVersion).trim();}
    if(body.appReleaseUrl!==undefined){if(typeof body.appReleaseUrl!=="string"||body.appReleaseUrl.trim().length>500||!isHttpsUrl(body.appReleaseUrl))throw new ApiError(400,"INVALID_APP_RELEASE_URL","Use a valid HTTPS release or installer download URL no longer than 500 characters.");values.appReleaseUrl=body.appReleaseUrl.trim();}
    if(body.appReleaseNotes!==undefined){if(typeof body.appReleaseNotes!=="string")throw new ApiError(400,"INVALID_APP_RELEASE_NOTES","Release notes must be text.");values.appReleaseNotes=body.appReleaseNotes.trim().slice(0,4000);}
    if(body.returnAt!==undefined){const n=Number(body.returnAt);if(!Number.isFinite(n)||n<0||n>4102444800)throw new ApiError(400,"INVALID_RETURN_TIME","Choose a valid return date and time.");values.returnAt=String(Math.floor(n));}
    const effective=await readSiteControls(env);
    const nextLatest=values.appLatestVersion||effective.appLatestVersion;
    const nextMinimum=values.appMinimumVersion||effective.appMinimumVersion;
    if(compareAppVersions(nextMinimum,nextLatest)>0)throw new ApiError(400,"INVALID_APP_VERSION_RANGE","The minimum supported version cannot be newer than the latest version.");
    if(!Object.keys(values).length)throw new ApiError(400,"NO_CHANGES","Choose at least one setting to update.");
    const stmts=Object.entries(values).map(([k,v])=>env.DB.prepare("INSERT INTO site_controls(control_key,control_value,updated_by,updated_at) VALUES(?,?,?,?) ON CONFLICT(control_key) DO UPDATE SET control_value=excluded.control_value,updated_by=excluded.updated_by,updated_at=excluded.updated_at").bind(k,v,admin.email,now));
    await env.DB.batch(stmts);
    try{await env.DB.prepare("INSERT INTO admin_audit_log(id,actor_email,action,created_at) VALUES(?,?,?,?)").bind(randomHex(16),admin.email,"site_controls_updated:"+Object.keys(values).join(","),now).run();}catch(_){}
    return json({ok:true,controls:await readSiteControls(env),message:"Website controls saved."},200,headers);
  }catch(error){throwOrReturn(error,headers);}
}

function isValidAppVersion(value) {
  return /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(String(value||"").trim());
}
function compareAppVersions(a,b) {
  const left=String(a||"0.0.0").split(".").map(Number),right=String(b||"0.0.0").split(".").map(Number);
  for(let i=0;i<3;i++){const x=left[i]||0,y=right[i]||0;if(x!==y)return x<y?-1:1;}return 0;
}
function isHttpsUrl(value) {
  try{const u=new URL(String(value||""));return u.protocol==="https:"&&!u.username&&!u.password&&!!u.hostname;}catch(_){return false;}
}
function getAppUpdate(request,controls,headers) {
  const url=new URL(request.url),current=String(url.searchParams.get("version")||"").trim(),platform=String(url.searchParams.get("platform")||"windows").trim().toLowerCase();
  if(!isValidAppVersion(current))return json({ok:false,error:"INVALID_APP_VERSION",message:"A valid app version is required in major.minor.patch format."},400,headers);
  if(platform!=="windows")return json({ok:false,error:"UNSUPPORTED_PLATFORM",message:"This update channel currently supports the Windows desktop app."},400,headers);
  const latest=controls.appLatestVersion||DEFAULT_SITE_CONTROLS.appLatestVersion,minimum=controls.appMinimumVersion||DEFAULT_SITE_CONTROLS.appMinimumVersion;
  const updateAvailable=compareAppVersions(current,latest)<0;
  const updateRequired=updateAvailable&&(controls.appForceUpdate||compareAppVersions(current,minimum)<0);
  return json({ok:true,product:"414Unlock",channel:"stable",platform,currentVersion:current,latestVersion:latest,minimumVersion:minimum,updateAvailable,updateRequired,forceUpdate:updateRequired,releaseUrl:controls.appReleaseUrl||DEFAULT_SITE_CONTROLS.appReleaseUrl,releaseNotes:controls.appReleaseNotes||"",publishedAt:Number(controls.appPublishedAt)||0,checkedAt:Math.floor(Date.now()/1000),message:updateRequired?"Please update 414Unlock before continuing.":updateAvailable?"A newer version of 414Unlock is available.":"You are using the latest version."},200,headers);
}

function isSupportedCountry(request) { const cf=request&&request.cf||{};const code=String(cf.country||request.headers.get("cf-ipcountry")||"").trim().toUpperCase();return code==="GM"; }
function countryNotSupported(headers) { return json({ error:"COUNTRY_NOT_SUPPORTED", message:"Sorry, this country isn't supported. Contact us at 414unlock@gmail.com if you have any questions or requests." },403,headers); }
function isOriginAllowed(origin, env) {
  if (!origin) return true;
  const allowed = (env.SITE_ORIGIN || "https://414unlock.pages.dev").split(",").map((x) => x.trim()).filter(Boolean);
  return allowed.includes(origin) || origin === "http://127.0.0.1" || origin === "http://localhost";
}
function corsHeaders(origin, env) {
  const h = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  };
  if (isOriginAllowed(origin, env)) h["Access-Control-Allow-Origin"] = origin || (env.SITE_ORIGIN || "https://414unlock.pages.dev").split(",")[0].trim();
  return h;
}
function json(value, status, headers) {
  return new Response(JSON.stringify(value), { status: status || 200, headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });
}
function safeErrorCode(error) { return error && typeof error.name === "string" ? error.name : "Error"; }
class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; this.publicMessage = message; }
}
async function readJson(request) {
  const type = request.headers.get("Content-Type") || "";
  if (!type.toLowerCase().includes("application/json")) throw new ApiError(415, "JSON_REQUIRED", "Send a JSON request.");
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 128 * 1024) throw new ApiError(413, "BODY_TOO_LARGE", "The request is too large.");
  try { return await request.json(); } catch (_) { throw new ApiError(400, "INVALID_JSON", "The request body is invalid."); }
}
function randomBytes(length) { const out = new Uint8Array(length); crypto.getRandomValues(out); return out; }
function randomHex(length) { return Array.from(randomBytes(length), (b) => b.toString(16).padStart(2, "0")).join(""); }
function base64url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function base64urlText(value) { return base64url(encoder.encode(value)); }
function fromBase64url(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded), bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function bytesToHex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""); }
async function sha256Hex(value) {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}
async function keyedHash(value, env) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.JWT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value))));
}
async function hmacBytes(value, secret) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}
async function requestIdentity(request, env) {
  const ip=request.headers.get("CF-Connecting-IP")||"unknown",agent=(request.headers.get("User-Agent")||"unknown").slice(0,500),cf=request.cf||{};
  return {ipHash:await keyedHash("414unlock-ip:"+ip,env),userAgentHash:await keyedHash("414unlock-agent:"+agent,env),country:String(cf.country||"XX").slice(0,2).toUpperCase(),asn:String(cf.asn||"").slice(0,20)};
}
async function recordSecurityEvent(env,identity,action,outcome,reason,email) {
  const now=Math.floor(Date.now()/1000),emailHash=email?await keyedHash("414unlock-email:"+String(email).trim().toLowerCase(),env):"";
  await env.DB.prepare("INSERT INTO auth_security_events (id,action,outcome,reason,ip_hash,email_hash,country,asn,user_agent_hash,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .bind(randomHex(16),String(action).slice(0,60),outcome==="allowed"?"allowed":"blocked",String(reason||"").slice(0,120),identity.ipHash,emailHash,identity.country,identity.asn,identity.userAgentHash,now).run();
}
function hasLeadingZeroBits(hex,bits) {
  if(typeof hex!=="string"||!/^[a-f0-9]{64}$/i.test(hex)||!Number.isInteger(bits)||bits<1||bits>24)return false;
  let remaining=bits;
  for(let i=0;i<hex.length&&remaining>0;i++){const nibble=parseInt(hex[i],16);if(remaining>=4){if(nibble!==0)return false;remaining-=4;}else{return (nibble>>(4-remaining))===0;}}
  return remaining===0;
}
async function beginBrowserChallenge(request,env,headers) {
  try {
    const body=await readJson(request),purpose=String(body.purpose||"").trim();
    if(!["signup","login","admin_bootstrap"].includes(purpose))throw new ApiError(400,"INVALID_BROWSER_CHECK","The browser check request is invalid.");
    const identity=await requestIdentity(request,env),now=Math.floor(Date.now()/1000);
    await env.DB.prepare("DELETE FROM auth_browser_challenges WHERE expires_at < ?").bind(now-600).run();
    await env.DB.prepare("DELETE FROM auth_security_events WHERE created_at < ?").bind(now-7776000).run();
    const issued=await env.DB.prepare("SELECT COUNT(*) AS count FROM auth_browser_challenges WHERE ip_hash=? AND created_at>?").bind(identity.ipHash,now-600).first();
    if(Number(issued&&issued.count||0)>=24){await recordSecurityEvent(env,identity,"browser_challenge_rate_limited","blocked","challenge_rate_limit","");throw new ApiError(429,"BROWSER_CHECK_RATE_LIMIT","Too many security checks were requested. Please try again later.");}
    const id=randomHex(16),nonce=randomHex(32),expiresAt=now+120,nonceHash=await keyedHash("browser-challenge:"+id+":"+nonce,env);
    await env.DB.prepare("INSERT INTO auth_browser_challenges (id,purpose,nonce_hash,ip_hash,user_agent_hash,expires_at,attempts,used_at,created_at) VALUES (?,?,?,?,?,?,0,NULL,?)").bind(id,purpose,nonceHash,identity.ipHash,identity.userAgentHash,expiresAt,now).run();
    return json({ok:true,challengeId:id,nonce,difficulty:12,expiresAt},200,headers);
  } catch(error){throwOrReturn(error,headers);}
}
async function verifyBrowserChallenge(request,env,body,expectedPurpose) {
  const identity=await requestIdentity(request,env),check=body&&body.browserVerification||{},id=typeof check.challengeId==="string"?check.challengeId.trim().toLowerCase():"",nonce=typeof check.nonce==="string"?check.nonce.trim().toLowerCase():"",proof=typeof check.proof==="string"?check.proof.trim().toLowerCase():"",counter=Number(check.counter),signals=check.signals||{};
  const reject=async reason=>{try{if(/^[a-f0-9]{32}$/.test(id)){await env.DB.prepare("UPDATE auth_browser_challenges SET attempts=attempts+1 WHERE id=? AND used_at IS NULL AND expires_at>? AND attempts<3").bind(id,Math.floor(Date.now()/1000)).run();}await recordSecurityEvent(env,identity,"browser_challenge_failed","blocked",reason,body&&body.email);}catch(_){}throw new ApiError(403,"BROWSER_VERIFICATION_FAILED","We couldn't verify this browser session. Refresh the page and try again.");};
  if(!/^[a-f0-9]{32}$/.test(id)||!/^[a-f0-9]{64}$/.test(nonce)||!/^[a-f0-9]{64}$/.test(proof)||!Number.isSafeInteger(counter)||counter<0||counter>10000000)return reject("malformed_proof");
  if(signals.webCrypto!==true||signals.webdriver===true||!Array.isArray(signals.languages)||signals.languages.length<1||signals.languages.length>5||signals.languages.some(v=>typeof v!=="string"||v.length<1||v.length>24))return reject("browser_signal_anomaly");
  const row=await env.DB.prepare("SELECT id,purpose,nonce_hash,ip_hash,user_agent_hash,expires_at,attempts,used_at FROM auth_browser_challenges WHERE id=?").bind(id).first(),now=Math.floor(Date.now()/1000);
  if(!row||row.purpose!==expectedPurpose||row.used_at||row.expires_at<=now||Number(row.attempts||0)>=3||!constantTimeEqual(row.ip_hash,identity.ipHash)||!constantTimeEqual(row.user_agent_hash,identity.userAgentHash))return reject("expired_replayed_or_changed_browser");
  const expectedNonceHash=await keyedHash("browser-challenge:"+id+":"+nonce,env);
  if(!constantTimeEqual(row.nonce_hash,expectedNonceHash))return reject("nonce_mismatch");
  const actual=await sha256Hex(nonce+":"+String(counter));
  if(!constantTimeEqual(actual,proof)||!hasLeadingZeroBits(actual,12))return reject("invalid_work_proof");
  const used=await env.DB.prepare("UPDATE auth_browser_challenges SET used_at=? WHERE id=? AND purpose=? AND used_at IS NULL AND expires_at>? AND ip_hash=? AND user_agent_hash=? RETURNING id").bind(now,id,expectedPurpose,now,identity.ipHash,identity.userAgentHash).first();
  if(!used)return reject("challenge_already_used");
  await recordSecurityEvent(env,identity,"browser_challenge_passed","allowed",expectedPurpose,body&&body.email);
  return identity;
}
async function enforceLoginRateLimit(env,identity,email) {
  const since=Math.floor(Date.now()/1000)-900,emailHash=await keyedHash("414unlock-email:"+String(email||"").trim().toLowerCase(),env);
  const [ipFailures,emailFailures]=await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS count FROM auth_security_events WHERE action='login_failed' AND ip_hash=? AND created_at>?").bind(identity.ipHash,since).first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM auth_security_events WHERE action='login_failed' AND email_hash=? AND created_at>?").bind(emailHash,since).first()
  ]);
  return Number(ipFailures&&ipFailures.count||0)>=40||Number(emailFailures&&emailFailures.count||0)>=8;
}
async function createPasswordHash(password, saltHex) {
  // Cloudflare Workers expects an algorithm object for PBKDF2 key import.
  // Stay within the Workers runtime ceiling while retaining PBKDF2-SHA-256 and the 256-bit output format.
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const salt = Uint8Array.from(saltHex.match(/.{2}/g).map((x) => parseInt(x, 16)));
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PASSWORD_ITERATIONS, hash: "SHA-256" },
    key,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}
function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return result === 0;
}
async function issueToken(user, env) {
  const now = Math.floor(Date.now() / 1000);
  const head = base64urlText(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64urlText(JSON.stringify({ sub: user.id, email: user.email, ver: Number(user.auth_version || 0), iat: now, exp: now + TOKEN_TTL_SECONDS, iss: "414unlock-auth" }));
  const signingInput = head + "." + body;
  return signingInput + "." + base64url(await hmacBytes(signingInput, env.JWT_SECRET));
}
async function readToken(request, env) {
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) throw new ApiError(401, "AUTH_REQUIRED", "Sign in to continue.");
  const parts = header.slice(7).trim().split(".");
  if (parts.length !== 3) throw new ApiError(401, "INVALID_SESSION", "Your session is invalid. Sign in again.");
  const expected = base64url(await hmacBytes(parts[0] + "." + parts[1], env.JWT_SECRET));
  if (!constantTimeEqual(expected, parts[2])) throw new ApiError(401, "INVALID_SESSION", "Your session is invalid. Sign in again.");
  let claims;
  try { claims = JSON.parse(decoder.decode(fromBase64url(parts[1]))); } catch (_) { throw new ApiError(401, "INVALID_SESSION", "Your session is invalid. Sign in again."); }
  if (!claims.sub || !claims.exp || claims.iss !== "414unlock-auth" || claims.exp <= Math.floor(Date.now() / 1000)) throw new ApiError(401, "SESSION_EXPIRED", "Your session expired. Sign in again.");
  const user = await env.DB.prepare("SELECT id, full_name, email, email_verified, created_at, account_active, auth_version, deleted_at FROM users WHERE id = ?").bind(claims.sub).first();
  if (!user || user.deleted_at) throw new ApiError(401, "INVALID_SESSION", "Your session is invalid. Sign in again.");
  if (Number(user.account_active) !== 1) throw new ApiError(403, "ACCOUNT_DISABLED", "This 414Unlock account is currently deactivated. Contact support.");
  if (Number(claims.ver || 0) !== Number(user.auth_version || 0)) throw new ApiError(401, "SESSION_REVOKED", "Your account session has been reset. Sign in again.");
  return user;
}
function publicUser(user) { return { id: user.id, fullName: user.full_name, email: user.email, emailVerified: !!user.email_verified, active: Number(user.account_active) !== 0 }; }
function validEmail(email) { return typeof email === "string" && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email); }
function htmlEscape(value) { return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function generateCode() { return String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0"); }
async function signup(request,env,headers) {
  let stage="read_body",identity=null,email="";
  try{
    const body=await readJson(request);
    email=typeof body.email==="string"?body.email.trim().toLowerCase():"";
    stage="browser_verification";
    identity=await verifyBrowserChallenge(request,env,body,"signup");
    stage="validate_input";
    const fullName=typeof body.fullName==="string"?body.fullName.trim():"",password=typeof body.password==="string"?body.password:"";
    if(fullName.length<2||fullName.length>120)throw new ApiError(400,"INVALID_NAME","Enter your full name.");
    if(!validEmail(email))throw new ApiError(400,"INVALID_EMAIL","Enter a valid email address.");
    if(password.length<10||password.length>128)throw new ApiError(400,"INVALID_PASSWORD","Use a password between 10 and 128 characters.");
    if(isAdminEmail(email,env)){
      try{await recordSecurityEvent(env,identity,"signup_admin_blocked","blocked","admin_email_requires_private_setup",email);}catch(_){}
      throw new ApiError(403,"ADMIN_INVITE_REQUIRED","The administrator account must be created through the private first-time setup link.");
    }
    stage="check_existing_account";
    const existing=await env.DB.prepare("SELECT id FROM users WHERE email=?").bind(email).first();
    if(existing)throw new ApiError(409,"ACCOUNT_EXISTS","An account already exists for this email. Try signing in.");
    stage="password_hash";
    const id=randomHex(16),salt=randomHex(16),passwordHash=await createPasswordHash(password,salt),now=Math.floor(Date.now()/1000);
    stage="insert_user";
    await env.DB.prepare("INSERT INTO users (id,full_name,email,password_salt,password_hash,email_verified,created_at) VALUES (?,?,?,?,?,1,?)").bind(id,fullName,email,salt,passwordHash,now).run();
    stage="read_created_user";
    const user=await env.DB.prepare("SELECT id,full_name,email,email_verified,account_active,auth_version FROM users WHERE id=?").bind(id).first();
    if(!user)throw new Error("signup_user_readback_missing");
    stage="record_signup_success";
    await recordSecurityEvent(env,identity,"signup","allowed","account_created",email);
    stage="issue_session";
    return json({ok:true,token:await issueToken(user,env),user:publicUser(user),message:"Your account is ready."},201,headers);
  }catch(error){
    if(!(error instanceof ApiError)&&identity){
      try{await recordSecurityEvent(env,identity,"signup_internal_error","blocked",stage+":"+safeErrorCode(error),email);}catch(_){}
    }
    throwOrReturn(error,headers);
  }
}
async function login(request,env,headers) {
  let stage="read_body",identity=null,email="";
  try{
    const body=await readJson(request);
    email=typeof body.email==="string"?body.email.trim().toLowerCase():"";
    const password=typeof body.password==="string"?body.password:"";
    stage="browser_verification";
    identity=await verifyBrowserChallenge(request,env,body,"login");
    stage="validate_input";
    if(!validEmail(email)||!password)throw new ApiError(400,"INVALID_CREDENTIALS","Enter your email and password.");
    stage="login_rate_limit";
    if(await enforceLoginRateLimit(env,identity,email)){await recordSecurityEvent(env,identity,"login_rate_limited","blocked","repeated_failed_signins",email);throw new ApiError(429,"LOGIN_RATE_LIMITED","Too many unsuccessful sign-in attempts. Try again later.");}
    stage="load_account";
    const user=await env.DB.prepare("SELECT id,full_name,email,password_salt,password_hash,email_verified,account_active,auth_version,deleted_at FROM users WHERE email=?").bind(email).first();
    stage="password_hash";
    const passwordHash=await createPasswordHash(password,user?user.password_salt:"00000000000000000000000000000000");
    if(!user||!constantTimeEqual(passwordHash,user.password_hash)){stage="record_login_failure";await recordSecurityEvent(env,identity,"login_failed","blocked","invalid_credentials",email);throw new ApiError(401,"INVALID_CREDENTIALS","Email or password is incorrect.");}
    if(user.deleted_at)throw new ApiError(403,"ACCOUNT_DELETED","This account has been deleted. Contact support to request recovery.");
    if(Number(user.account_active)!==1)throw new ApiError(403,"ACCOUNT_DISABLED","This 414Unlock account is currently deactivated. Contact support.");
    if(!user.email_verified){stage="mark_email_verified";await env.DB.prepare("UPDATE users SET email_verified=1 WHERE id=?").bind(user.id).run();user.email_verified=1;}
    stage="record_login_success";
    await recordSecurityEvent(env,identity,"login","allowed","credentials_accepted",email);
    stage="issue_session";
    return json({ok:true,token:await issueToken(user,env),user:publicUser(user)},200,headers);
  }catch(error){
    if(!(error instanceof ApiError)&&identity){
      try{await recordSecurityEvent(env,identity,"login_internal_error","blocked",stage+":"+safeErrorCode(error),email);}catch(_){}
    }
    throwOrReturn(error,headers);
  }
}
async function getMe(request, env, headers) {
  try { const user = await readToken(request, env); return json({ ok: true, user: publicUser(user) }, 200, headers); }
  catch (error) { throwOrReturn(error, headers); }
}
async function createAppCode(request, env, headers) {
  try {
    const user = await readToken(request, env), now = Math.floor(Date.now() / 1000), code = randomHex(24), codeHash = await keyedHash("app:" + code, env);
    await env.DB.prepare("INSERT INTO app_codes (code_hash,user_id,expires_at,used_at,created_at) VALUES (?,?,?,NULL,?)").bind(codeHash, user.id, now + APP_CODE_TTL_SECONDS, now).run();
    return json({ ok: true, code, expiresIn: APP_CODE_TTL_SECONDS }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}
async function redeemAppCode(request, env, headers) {
  try {
    const body = await readJson(request), code = typeof body.code === "string" ? body.code.trim() : "";
    if (!/^[a-f0-9]{48}$/.test(code)) throw new ApiError(400, "INVALID_APP_CODE", "The sign-in code is invalid or expired.");
    const codeHash = await keyedHash("app:" + code, env), now = Math.floor(Date.now() / 1000);
    const used = await env.DB.prepare("UPDATE app_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING user_id").bind(now, codeHash, now).first();
    if (!used) throw new ApiError(400, "INVALID_APP_CODE", "The sign-in code is invalid or expired. Start sign-in again.");
    const user = await env.DB.prepare("SELECT id,full_name,email,email_verified,account_active,auth_version,deleted_at FROM users WHERE id = ?").bind(used.user_id).first();
    if (!user || user.deleted_at) throw new ApiError(401, "AUTH_REQUIRED", "Sign in again to continue.");
    if (Number(user.account_active) !== 1) throw new ApiError(403, "ACCOUNT_DISABLED", "This 414Unlock account is currently deactivated. Contact support.");
    return json({ ok: true, token: await issueToken(user, env), user: publicUser(user) }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}
async function verificationStatus(request, env, headers) {
  try {
    const user = await readToken(request, env);
    // Account verification is an account-level approval. Match the authorization
    // checks used by service endpoints: a later pending/rejected application must
    // never hide an approval that is already on record.
    const approved = await env.DB.prepare(
      "SELECT id,status,review_note,submitted_at,reviewed_at FROM verification_submissions WHERE user_id = ? AND status = 'approved' ORDER BY reviewed_at DESC, submitted_at DESC LIMIT 1"
    ).bind(user.id).first();
    const row = approved || await env.DB.prepare(
      "SELECT id,status,review_note,submitted_at,reviewed_at FROM verification_submissions WHERE user_id = ? ORDER BY submitted_at DESC LIMIT 1"
    ).bind(user.id).first();
    if (!row) return json({ ok: true, status: "not_submitted", approved: false }, 200, headers);
    return json({
      ok: true,
      status: row.status,
      approved: row.status === "approved",
      submissionId: row.id,
      submittedAt: row.submitted_at,
      reviewedAt: row.reviewed_at,
      note: row.review_note || ""
    }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}
function cloudinaryConfigured(env) { return Boolean(String(env.CLOUDINARY_CLOUD_NAME || "").trim() && String(env.CLOUDINARY_API_KEY || "").trim() && String(env.CLOUDINARY_API_SECRET || "").trim()); }
async function sha1Hex(value) { return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-1", encoder.encode(value)))); }
function cloudinaryApiBase(env) {
  if (!cloudinaryConfigured(env)) throw new ApiError(503, "PRIVATE_STORAGE_NOT_CONFIGURED", "Private document storage is not configured yet.");
  return "https://api.cloudinary.com/v1_1/" + encodeURIComponent(env.CLOUDINARY_CLOUD_NAME);
}
function cloudinaryAuthorization(env) {
  const key = String(env.CLOUDINARY_API_KEY || "").trim(), secret = String(env.CLOUDINARY_API_SECRET || "").trim();
  return "Basic " + btoa(key + ":" + secret);
}
async function checkCloudinaryStorage(request, env, headers) {
  try {
    await requireAdmin(request, env);
    if (!cloudinaryConfigured(env)) throw new ApiError(503, "PRIVATE_STORAGE_NOT_CONFIGURED", "The Cloudinary cloud name, API key or API secret is missing from the Worker configuration.");
    let response, data = {};
    try {
      response = await fetch(cloudinaryApiBase(env) + "/ping", { method: "GET", headers: { Authorization: cloudinaryAuthorization(env) } });
      try { data = await response.json(); } catch (_) {}
    } catch (_) {
      console.error("Cloudinary storage check failed: cloudinary_network_error");
      return json({ ok: false, error: "PRIVATE_STORAGE_CHECK_FAILED", message: "The Worker could not reach Cloudinary. Check the Cloudinary service and try again." }, 502, headers);
    }
    if (!response.ok || String(data.status || "").toLowerCase() !== "ok") {
      const rejected = Number(response.status) === 401 || /invalid api key|invalid credentials|authentication failed|unauthorized/i.test(String(data && data.error && data.error.message || ""));
      const reason = rejected ? "cloudinary_auth_rejected" : "cloudinary_http_" + String(Number(response.status) || 0);
      console.error("Cloudinary storage check failed:", reason);
      return json({ ok: false, error: rejected ? "CLOUDINARY_AUTH_REJECTED" : "PRIVATE_STORAGE_CHECK_FAILED", message: rejected ? "Cloudinary rejected the API key or secret saved on this Worker. Replace both Worker secrets using the matching API key entry in Cloudinary, then run this test again. The values are never shown here." : "Cloudinary did not confirm that private storage is available. Check the provider account and retry." }, rejected ? 503 : 502, headers);
    }
    return json({ ok: true, provider: "Cloudinary", authenticated: true, message: "Cloudinary accepted the Worker credentials. Private document storage is reachable." }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

function cloudinaryUploadFailureReason(status, data) {
  const message = String(data && data.error && data.error.message || "").toLowerCase();
  if (Number(status) === 401 || /invalid api key|invalid credentials|authentication failed|unauthorized/.test(message)) return "cloudinary_auth_rejected";
  if (/invalid signature/.test(message)) return "cloudinary_signature_rejected";
  if (/file size|too large|maximum.*size/.test(message)) return "cloudinary_file_too_large";
  if (/not allowed|not permitted|access mode|authenticated/.test(message)) return "cloudinary_policy_rejected";
  if (!status && (!data || !data.public_id)) return "cloudinary_bad_response";
  return "cloudinary_http_" + String(Number(status) || 0);
}
async function uploadCloudinaryDocument(file, documentId, env) {
  // Use Cloudinary's documented server-side HTTP Basic Auth flow; never expose credentials to the browser.
  // Dynamic-folder accounts require asset_folder to select the storage folder independently of public_id.
  const publicId = documentId, extension = String(documentId).split(".").pop() || "bin", body = new FormData();
  body.append("file", file, "identity-document." + extension);
  body.append("public_id", publicId);
  body.append("asset_folder", "414unlock/verification");
  body.append("type", "authenticated");
  const response = await fetch(cloudinaryApiBase(env) + "/raw/upload", {
    method: "POST",
    headers: { Authorization: cloudinaryAuthorization(env) },
    body
  });
  let data = {}; try { data = await response.json(); } catch (_) {}
  if (!response.ok || !data.public_id || !data.version) {
    const diagnosticReason = cloudinaryUploadFailureReason(response.status, data);
    console.error("Cloudinary upload failed:", diagnosticReason);
    const publicMessage = diagnosticReason === "cloudinary_auth_rejected"
      ? "Cloudinary rejected the private storage credentials. Your verification application was not submitted. Please contact support after storage has been restored."
      : "Your document could not be stored securely. Your verification application was not submitted; please try again later.";
    const error = new ApiError(502, "PRIVATE_STORAGE_UPLOAD_FAILED", publicMessage);
    error.diagnosticReason = diagnosticReason;
    throw error;
  }
  return "cloudinary:" + data.public_id + "|" + String(data.version);
}
function parseCloudinaryDocumentKey(value) {
  if (typeof value !== "string" || !value.startsWith("cloudinary:")) return null;
  const match = value.slice("cloudinary:".length).match(/^([A-Za-z0-9/_\-.]+)\|(\d+)$/);
  return match ? { publicId: match[1], version: match[2] } : null;
}
async function cloudinaryDocumentUrl(documentKey, env) {
  const asset = parseCloudinaryDocumentKey(documentKey);
  if (!asset) throw new ApiError(404, "DOCUMENT_NOT_AVAILABLE", "This document is not available for review.");
  const deliveryPath = "v" + asset.version + "/" + asset.publicId;
  const signature = base64url(new Uint8Array(await crypto.subtle.digest("SHA-1", encoder.encode(deliveryPath + env.CLOUDINARY_API_SECRET)))).slice(0, 8);
  return "https://res.cloudinary.com/" + encodeURIComponent(env.CLOUDINARY_CLOUD_NAME) + "/raw/authenticated/s--" + signature + "--/" + deliveryPath.split("/").map(encodeURIComponent).join("/");
}
async function deleteCloudinaryDocument(documentKey, env) {
  if (!documentKey) return;
  const asset = parseCloudinaryDocumentKey(documentKey);
  if (!asset) throw new ApiError(409, "DOCUMENT_REFERENCE_INVALID", "The stored document reference is invalid; the review was not completed.");
  const body = new FormData();
  body.append("public_id", asset.publicId);
  body.append("type", "authenticated");
  body.append("invalidate", "true");
  const response = await fetch(cloudinaryApiBase(env) + "/raw/destroy", {
    method: "POST",
    headers: { Authorization: cloudinaryAuthorization(env) },
    body
  });
  let data = {}; try { data = await response.json(); } catch (_) {}
  if (!response.ok || (data.result && !["ok", "not found"].includes(String(data.result).toLowerCase()))) {
    console.error("Cloudinary delete failed:", Number(response.status));
    throw new ApiError(502, "PRIVATE_STORAGE_DELETE_FAILED", "The stored document could not be deleted securely. The application was not changed.");
  }
}

async function submitVerification(request, env, headers) {
  let documentKey = null, identity = null, userEmail = "";
  try {
    const user = await readToken(request, env), type = request.headers.get("Content-Type") || "";
    identity = await requestIdentity(request, env);
    userEmail = user.email;
    if (!cloudinaryConfigured(env)) throw new ApiError(503, "PRIVATE_STORAGE_NOT_CONFIGURED", "Private document storage is not configured yet.");
    if (!type.toLowerCase().includes("multipart/form-data")) throw new ApiError(415, "MULTIPART_REQUIRED", "Upload the application as a multipart form.");
    const form = await request.formData(), legalName = String(form.get("legalName") || "").trim(), country = String(form.get("country") || "").trim();
    const applicantType = String(form.get("applicantType") || ""), termsAccepted = String(form.get("termsAccepted") || "") === "true";
    const termsVersion = String(form.get("termsVersion") || env.TERMS_VERSION || "unknown").slice(0, 40), file = form.get("document");
    if (legalName.length < 2 || legalName.length > 120 || country.length < 2 || country.length > 80) throw new ApiError(400, "INVALID_DETAILS", "Check your name and document country.");
    if (!["professional", "individual"].includes(applicantType)) throw new ApiError(400, "INVALID_APPLICANT_TYPE", "Choose a valid applicant type.");
    if (!termsAccepted) throw new ApiError(400, "TERMS_REQUIRED", "Accept the current terms and privacy notice.");
    if (!(file instanceof File) || file.size < 1 || file.size > MAX_DOCUMENT_BYTES || !ALLOWED_TYPES.has(file.type)) throw new ApiError(400, "INVALID_DOCUMENT", "Upload a PDF, PNG or JPG no larger than 7 MB.");
    const pending = await env.DB.prepare("SELECT id FROM verification_submissions WHERE user_id = ? AND status = 'pending' LIMIT 1").bind(user.id).first();
    if (pending) throw new ApiError(409, "APPLICATION_PENDING", "You already have an application awaiting review.");
    const id = randomHex(16), now = Math.floor(Date.now() / 1000), ext = file.type === "application/pdf" ? "pdf" : file.type === "image/png" ? "png" : "jpg";
    documentKey = await uploadCloudinaryDocument(file, id + "." + ext, env);
    const originalName = String(file.name || "document").replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 100);
    await env.DB.prepare("INSERT INTO verification_submissions (id,user_id,legal_name,country,applicant_type,document_key,document_name,document_type,status,terms_version,terms_accepted_at,submitted_at) VALUES (?,?,?,?,?,?,?,?, 'pending',?,?,?)")
      .bind(id, user.id, legalName, country, applicantType, documentKey, originalName, file.type, termsVersion, now, now).run();
    return json({ ok: true, status: "pending", submissionId: id, message: "Your application has been submitted for review." }, 201, headers);
  } catch (error) {
    if (identity && error && error.code === "PRIVATE_STORAGE_UPLOAD_FAILED") {
      try { await recordSecurityEvent(env, identity, "document_storage_upload_failed", "blocked", error.diagnosticReason || "cloudinary_upload_failed", userEmail); } catch (_) {}
    }
    if (documentKey) { try { await deleteCloudinaryDocument(documentKey, env); } catch (_) {} }
    throwOrReturn(error, headers);
  }
}
async function requireAdmin(request, env) {
  const user = await readToken(request, env), allowed = (env.ADMIN_EMAILS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(user.email.toLowerCase())) throw new ApiError(403, "ADMIN_REQUIRED", "Administrator access is required.");
  return user;
}
function isAdminEmail(email, env) {
  return (env.ADMIN_EMAILS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).includes(String(email || "").toLowerCase());
}
async function listMySupportTickets(request, env, headers) {
  try {
    const user = await readToken(request, env);
    const data = await env.DB.prepare(
      `SELECT t.id,t.subject,t.status,t.created_at,t.updated_at,
        (SELECT m.body FROM support_messages m WHERE m.ticket_id=t.id ORDER BY m.created_at DESC LIMIT 1) AS latest_message,
        (SELECT m.sender_type FROM support_messages m WHERE m.ticket_id=t.id ORDER BY m.created_at DESC LIMIT 1) AS latest_sender
       FROM support_tickets t WHERE t.user_id=? ORDER BY t.updated_at DESC LIMIT 50`
    ).bind(user.id).all();
    return json({ ok:true, tickets:(data.results||[]).map((t)=>({id:t.id,subject:t.subject,status:t.status,createdAt:t.created_at,updatedAt:t.updated_at,latestMessage:t.latest_message||"",latestSender:t.latest_sender||""})) },200,headers);
  } catch(error){throwOrReturn(error,headers);}
}
async function createSupportTicket(request, env, headers) {
  try {
    const user=await readToken(request,env),body=await readJson(request);
    const subject=typeof body.subject==="string"?body.subject.trim().slice(0,120):"";
    const message=typeof body.message==="string"?body.message.trim().slice(0,4000):"";
    if(subject.length<3)throw new ApiError(400,"INVALID_SUPPORT_SUBJECT","Enter a subject with at least 3 characters.");
    if(message.length<2)throw new ApiError(400,"INVALID_SUPPORT_MESSAGE","Enter a message for support.");
    const now=Math.floor(Date.now()/1000),id=randomHex(16),messageId=randomHex(16);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO support_tickets (id,user_id,subject,status,created_at,updated_at,last_message_at) VALUES (?,?,?,'open',?,?,?)").bind(id,user.id,subject,now,now,now),
      env.DB.prepare("INSERT INTO support_messages (id,ticket_id,sender_type,sender_email,body,created_at) VALUES (?,?,'customer',?,?,?)").bind(messageId,id,user.email,message,now)
    ]);
    return json({ok:true,ticket:{id,subject,status:"open",createdAt:now,updatedAt:now},message:"Your message has been sent to 414Unlock support."},201,headers);
  } catch(error){throwOrReturn(error,headers);}
}
async function getSupportTicketMessages(request, env, headers, id) {
  try {
    const user=await readToken(request,env),admin=isAdminEmail(user.email,env);
    const ticket=await env.DB.prepare("SELECT id,user_id,subject,status,created_at,updated_at FROM support_tickets WHERE id=?").bind(id).first();
    if(!ticket||(!admin&&ticket.user_id!==user.id))throw new ApiError(404,"SUPPORT_TICKET_NOT_FOUND","That support conversation could not be found.");
    const data=await env.DB.prepare("SELECT id,sender_type,sender_email,body,created_at FROM support_messages WHERE ticket_id=? ORDER BY created_at ASC LIMIT 300").bind(id).all();
    return json({ok:true,ticket:{id:ticket.id,subject:ticket.subject,status:ticket.status,createdAt:ticket.created_at,updatedAt:ticket.updated_at},messages:(data.results||[]).map((m)=>({id:m.id,senderType:m.sender_type,senderEmail:m.sender_email,body:m.body,createdAt:m.created_at}))},200,headers);
  } catch(error){throwOrReturn(error,headers);}
}
async function postSupportTicketMessage(request, env, headers, id) {
  try {
    const user=await readToken(request,env),admin=isAdminEmail(user.email,env),body=await readJson(request);
    const message=typeof body.message==="string"?body.message.trim().slice(0,4000):"";
    if(message.length<2)throw new ApiError(400,"INVALID_SUPPORT_MESSAGE","Enter a message before sending.");
    const ticket=await env.DB.prepare("SELECT id,user_id,status FROM support_tickets WHERE id=?").bind(id).first();
    if(!ticket||(!admin&&ticket.user_id!==user.id))throw new ApiError(404,"SUPPORT_TICKET_NOT_FOUND","That support conversation could not be found.");
    const now=Math.floor(Date.now()/1000),sender=admin?"admin":"customer";
    await env.DB.batch([
      env.DB.prepare("INSERT INTO support_messages (id,ticket_id,sender_type,sender_email,body,created_at) VALUES (?,?,?,?,?,?)").bind(randomHex(16),id,sender,user.email,message,now),
      env.DB.prepare("UPDATE support_tickets SET status=?,updated_at=?,last_message_at=? WHERE id=?").bind(admin?ticket.status:"open",now,now,id)
    ]);
    return json({ok:true,message:{senderType:sender,body:message,createdAt:now},messageText:"Message sent."},201,headers);
  } catch(error){throwOrReturn(error,headers);}
}
async function listAdminSupportTickets(request, env, headers) {
  try {
    await requireAdmin(request,env);
    const statusParam=new URL(request.url).searchParams.get("status")||"open";
    if(!["open","closed","all"].includes(statusParam))throw new ApiError(400,"INVALID_SUPPORT_FILTER","Choose open, closed, or all.");
    const sql=`SELECT t.id,t.user_id,t.subject,t.status,t.created_at,t.updated_at,u.full_name,u.email,
      (SELECT m.body FROM support_messages m WHERE m.ticket_id=t.id ORDER BY m.created_at DESC LIMIT 1) AS latest_message,
      (SELECT m.sender_type FROM support_messages m WHERE m.ticket_id=t.id ORDER BY m.created_at DESC LIMIT 1) AS latest_sender
      FROM support_tickets t JOIN users u ON u.id=t.user_id
      WHERE (?='all' OR t.status=?) ORDER BY CASE t.status WHEN 'open' THEN 0 ELSE 1 END,t.updated_at DESC LIMIT 100`;
    const data=await env.DB.prepare(sql).bind(statusParam,statusParam).all();
    return json({ok:true,tickets:(data.results||[]).map((t)=>({id:t.id,userId:t.user_id,fullName:t.full_name,email:t.email,subject:t.subject,status:t.status,createdAt:t.created_at,updatedAt:t.updated_at,latestMessage:t.latest_message||"",latestSender:t.latest_sender||""}))},200,headers);
  } catch(error){throwOrReturn(error,headers);}
}
async function updateAdminSupportTicketStatus(request, env, headers, id) {
  try {
    const admin=await requireAdmin(request,env),body=await readJson(request),status=String(body.status||"");
    if(!["open","closed"].includes(status))throw new ApiError(400,"INVALID_SUPPORT_STATUS","Choose open or closed.");
    const ticket=await env.DB.prepare("SELECT user_id FROM support_tickets WHERE id=?").bind(id).first();
    if(!ticket)throw new ApiError(404,"SUPPORT_TICKET_NOT_FOUND","That support conversation could not be found.");
    const now=Math.floor(Date.now()/1000);
    const result=await env.DB.prepare("UPDATE support_tickets SET status=?,updated_at=? WHERE id=?").bind(status,now,id).run();
    if(!result.meta||result.meta.changes!==1)throw new ApiError(404,"SUPPORT_TICKET_NOT_FOUND","That support conversation could not be found.");
    await env.DB.prepare("INSERT INTO admin_audit_log (id,actor_email,action,target_user_id,details,created_at) VALUES (?,?,?,?,?,?)").bind(randomHex(16),admin.email,"support_ticket_"+status,ticket.user_id,"ticket:"+id,now).run();
    return json({ok:true,status,message:"Support conversation "+status+"."},200,headers);
  } catch(error){throwOrReturn(error,headers);}
}

async function listSubmissions(request, env, headers) {
  try {
    await requireAdmin(request, env);
    const data = await env.DB.prepare("SELECT s.id,s.user_id,s.legal_name,s.country,s.applicant_type,s.document_name,s.document_type,s.status,s.submitted_at,u.email FROM verification_submissions s JOIN users u ON u.id=s.user_id WHERE s.status='pending' ORDER BY s.submitted_at ASC LIMIT 100").all();
    return json({ ok: true, submissions: (data.results || []).map((s) => ({ id: s.id, userId: s.user_id, legalName: s.legal_name, country: s.country, applicantType: s.applicant_type, documentName: s.document_name, documentType: s.document_type, status: s.status, submittedAt: s.submitted_at, email: s.email })) }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}
async function getSubmissionDocument(request, env, headers, id) {
  try {
    await requireAdmin(request, env);
    if (!cloudinaryConfigured(env)) throw new ApiError(503, "PRIVATE_STORAGE_NOT_CONFIGURED", "Private document storage is not configured yet.");
    const row = await env.DB.prepare("SELECT document_key,document_type,status FROM verification_submissions WHERE id = ?").bind(id).first();
    if (!row || !row.document_key || row.status !== "pending") throw new ApiError(404, "DOCUMENT_NOT_AVAILABLE", "This document is not available for review.");
    const secureUrl = await cloudinaryDocumentUrl(row.document_key, env);
    const upstream = await fetch(secureUrl, { headers: { "Accept": row.document_type } });
    if (!upstream.ok) throw new ApiError(502, "DOCUMENT_RETRIEVAL_FAILED", "The private document could not be retrieved from storage.");
    return new Response(upstream.body, { status: 200, headers: { ...headers, "Content-Type": row.document_type, "Content-Disposition": "inline; filename=\"verification-document\"", "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" } });
  } catch (error) { throwOrReturn(error, headers); }
}
async function reviewSubmission(request, env, headers, id) {
  try {
    const admin = await requireAdmin(request, env), body = await readJson(request);
    const decision = String(body.decision || ""), note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";
    if (!["approve", "reject"].includes(decision)) throw new ApiError(400, "INVALID_DECISION", "Choose approve or reject.");
    const row = await env.DB.prepare("SELECT id,document_key,status FROM verification_submissions WHERE id = ?").bind(id).first();
    if (!row || row.status !== "pending") throw new ApiError(404, "APPLICATION_NOT_PENDING", "This application is no longer pending.");
    if (row.document_key && !cloudinaryConfigured(env)) throw new ApiError(503, "PRIVATE_STORAGE_NOT_CONFIGURED", "Private document storage is not configured; the application was not changed.");
    if (row.document_key) await deleteCloudinaryDocument(row.document_key, env);
    const now = Math.floor(Date.now() / 1000), status = decision === "approve" ? "approved" : "rejected";
    const result = await env.DB.prepare("UPDATE verification_submissions SET status=?,review_note=?,reviewed_at=?,reviewed_by=? WHERE id=? AND status='pending'").bind(status, note, now, admin.email, id).run();
    if (!result.meta || result.meta.changes !== 1) throw new ApiError(409, "REVIEW_CONFLICT", "Another reviewer already handled this application.");
    if (row.document_key) {
      await env.DB.prepare("UPDATE verification_submissions SET document_key=NULL WHERE id=?").bind(id).run();
    }
    return json({ ok: true, status, message: "Application " + status + ". Uploaded document deleted after review." }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

const WALLET_MODEL_PRICES = Object.freeze({
  iphone_6: 1550,
  iphone_7: 1550,
  iphone_8: 1550,
  iphone_x: 1550,
  iphone_xr: 1550,
  iphone_11_12: 2050,
  iphone_13_14: 3050,
  iphone_15: 3550,
  iphone_16: 4050
});
const WALLET_MODEL_NAMES = Object.freeze({
  iphone_6: "iPhone 5S / 6 / 6 Plus / 6S / 6S Plus / SE (1st gen)",
  iphone_7: "iPhone 7 / 7 Plus",
  iphone_8: "iPhone 8 / 8 Plus",
  iphone_x: "iPhone X",
  iphone_xr: "iPhone XR / XS / XS Max / SE (2nd and 3rd gen)",
  iphone_11_12: "iPhone 11 & 12 Series",
  iphone_13_14: "iPhone 13 & 14 Series",
  iphone_15: "iPhone 15 Series",
  iphone_16: "iPhone 16 / 16e Series"
});

async function requireApprovedAccount(user, env) {
  const approved = await env.DB.prepare(
    "SELECT id FROM verification_submissions WHERE user_id=? AND status='approved' ORDER BY submitted_at DESC LIMIT 1"
  ).bind(user.id).first();
  if (!approved) throw new ApiError(403, "VERIFICATION_REQUIRED", "Complete account verification and wait for approval before using wallet top-ups or service requests.");
}

async function ensureWallet(userId, env, now) {
  await env.DB.prepare("INSERT OR IGNORE INTO wallets (user_id,balance,created_at,updated_at) VALUES (?,0,?,?)")
    .bind(userId, now, now).run();
}

function walletServiceName(serviceKey) {
  return serviceKey === "imei_check" ? "IMEI check" : "iPhone unlock service";
}

function publicWalletOrder(row) {
  return {
    id: row.id,
    serviceKey: row.service_key,
    serviceName: walletServiceName(row.service_key),
    modelKey: row.model_key,
    modelName: WALLET_MODEL_NAMES[row.model_key] || row.model_key,
    deviceModel: row.device_model,
    maskedIdentifier: row.masked_identifier,
    fastService: Boolean(row.fast_service),
    amountDue: Number(row.amount_due),
    status: row.status,
    checkCreditApplied: Boolean(row.check_credit_order_id),
    providerReference: row.provider_reference || "",
    adminNote: row.admin_note || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function redeemGiftCard(request, env, headers) {
  try {
    const user=await readToken(request,env),body=await readJson(request);
    const compact=String(body.code||"").toUpperCase().replace(/[\s-]/g,"");
    if(!/^414U[A-F0-9]{32}$/.test(compact))throw new ApiError(400,"INVALID_GIFT_CARD_CODE","Enter a valid 414Unlock gift-card code.");
    const code="414U-"+compact.slice(4,12)+"-"+compact.slice(12,20)+"-"+compact.slice(20,28)+"-"+compact.slice(28,36);
    const codeHash=await sha256Hex(code),now=Math.floor(Date.now()/1000);
    await ensureWallet(user.id,env,now);
    const prior=await env.DB.prepare("SELECT reservation_id,amount FROM gift_card_redemptions WHERE code_hash=? AND user_id=?").bind(codeHash,user.id).first();
    if(prior){
      await finalizeGiftCardReservation(env,prior.reservation_id,user.id);
      const wallet=await env.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(user.id).first();
      return json({ok:true,alreadyRedeemed:true,amount:Number(prior.amount),balance:Number(wallet?wallet.balance:0),message:"This gift card has already been added to your 414Unlock wallet."},200,headers);
    }
    if(!env.G4G_GIFTCARD_BRIDGE_SECRET||env.G4G_GIFTCARD_BRIDGE_SECRET.length<32)throw new ApiError(503,"GIFT_CARD_SERVICE_UNAVAILABLE","Gift-card redemption is temporarily unavailable. Please try again later.");
    const bridgeUrl="https://thcxylgigshrcqthsdat.supabase.co/functions/v1/g4g-414unlock-giftcard-bridge";
    let reservation;
    try{
      const response=await fetch(bridgeUrl,{method:"POST",headers:{"Content-Type":"application/json","x-414unlock-bridge-secret":env.G4G_GIFTCARD_BRIDGE_SECRET},body:JSON.stringify({action:"reserve",code,userId:user.id})});
      reservation=await response.json().catch(()=>({}));
      if(!response.ok||reservation.ok!==true){
        const status=response.status===404?404:response.status===409?409:response.status>=500?503:400;
        throw new ApiError(status,reservation.error||"GIFT_CARD_NOT_AVAILABLE",reservation.message||"This gift card is invalid, already used, or unavailable.");
      }
    }catch(error){if(error instanceof ApiError)throw error;throw new ApiError(503,"GIFT_CARD_SERVICE_UNAVAILABLE","We couldn't verify this gift card right now. Please try again.");}
    const reservationId=String(reservation.reservationId||""),amount=Number(reservation.amount);
    if(!/^[0-9a-f-]{36}$/i.test(reservationId)||!Number.isSafeInteger(amount)||amount<1||amount>100000)throw new ApiError(502,"GIFT_CARD_RESPONSE_INVALID","The gift-card service returned an invalid response. Please contact support.");
    try{
      await env.DB.prepare("INSERT INTO gift_card_redemptions (id,reservation_id,code_hash,user_id,amount,created_at) VALUES (?,?,?,?,?,?)").bind(randomHex(16),reservationId,codeHash,user.id,amount,now).run();
    }catch(error){
      const existing=await env.DB.prepare("SELECT user_id,reservation_id,amount FROM gift_card_redemptions WHERE code_hash=?").bind(codeHash).first();
      if(existing&&existing.user_id===user.id){
        await finalizeGiftCardReservation(env,existing.reservation_id,user.id);
        const wallet=await env.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(user.id).first();
        return json({ok:true,alreadyRedeemed:true,amount:Number(existing.amount),balance:Number(wallet?wallet.balance:0),message:"This gift card has already been added to your 414Unlock wallet."},200,headers);
      }
      try{await releaseGiftCardReservation(env,reservationId,user.id);}catch(_){}
      if(existing)throw new ApiError(409,"GIFT_CARD_ALREADY_REDEEMED","This gift card has already been redeemed.");
      throw error;
    }
    const wallet=await env.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(user.id).first();
    let finalized=true;
    try{await finalizeGiftCardReservation(env,reservationId,user.id);}catch(error){finalized=false;console.error("414Unlock gift-card finalization pending:",safeErrorCode(error));}
    return json({ok:true,amount,balance:Number(wallet?wallet.balance:0),finalized,message:finalized?"Gift card redeemed successfully. Your 414Unlock wallet has been credited.":"Your wallet has been credited. Final gift-card confirmation is syncing; do not redeem the code again."},200,headers);
  }catch(error){throwOrReturn(error,headers);}
}
async function giftCardBridgeAction(env,action,reservationId,userId){
  const response=await fetch("https://thcxylgigshrcqthsdat.supabase.co/functions/v1/g4g-414unlock-giftcard-bridge",{method:"POST",headers:{"Content-Type":"application/json","x-414unlock-bridge-secret":env.G4G_GIFTCARD_BRIDGE_SECRET||""},body:JSON.stringify({action,reservationId,userId})});
  const result=await response.json().catch(()=>({}));if(!response.ok||result.ok!==true)throw new Error(result.message||"Gift-card confirmation is unavailable.");return result;
}
async function finalizeGiftCardReservation(env,reservationId,userId){return giftCardBridgeAction(env,"finalize",reservationId,userId);}
async function releaseGiftCardReservation(env,reservationId,userId){return giftCardBridgeAction(env,"release",reservationId,userId);}

async function walletOverview(request, env, headers) {
  try {
    const user = await readToken(request, env), now = Math.floor(Date.now() / 1000);
    await ensureWallet(user.id, env, now);
    const wallet = await env.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(user.id).first();
    const transactions = await env.DB.prepare(
      "SELECT id,kind,amount,balance_after,reference,description,created_at FROM wallet_transactions WHERE user_id=? ORDER BY created_at DESC LIMIT 30"
    ).bind(user.id).all();
    const topups = await env.DB.prepare(
      "SELECT id,amount,request_reference,provider_reference,status,created_at,submitted_at,reviewed_at,review_note FROM topup_requests WHERE user_id=? ORDER BY created_at DESC LIMIT 20"
    ).bind(user.id).all();
    const orders = await env.DB.prepare(
      "SELECT id,service_key,model_key,device_model,masked_identifier,fast_service,amount_due,status,check_credit_order_id,provider_reference,admin_note,created_at,updated_at FROM service_orders WHERE user_id=? ORDER BY created_at DESC LIMIT 25"
    ).bind(user.id).all();
    const stats = await env.DB.prepare(
      "SELECT COUNT(*) AS total_orders, COALESCE(SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END),0) AS completed_orders, COALESCE(SUM(CASE WHEN status='rejected' THEN 1 ELSE 0 END),0) AS rejected_orders, (SELECT COALESCE(SUM(CASE WHEN kind='purchase' THEN -amount WHEN kind='refund' THEN -amount ELSE 0 END),0) FROM wallet_transactions WHERE user_id=?) AS credits_used FROM service_orders WHERE user_id=?"
    ).bind(user.id, user.id).first();
    return json({
      ok: true,
      balance: Number(wallet ? wallet.balance : 0),
      stats: { totalOrders: Number(stats && stats.total_orders || 0), completedOrders: Number(stats && stats.completed_orders || 0), rejectedOrders: Number(stats && stats.rejected_orders || 0), creditsUsed: Math.max(0, Number(stats && stats.credits_used || 0)) },
      transactions: (transactions.results || []).map((r) => ({
        id: r.id, kind: r.kind, amount: Number(r.amount), balanceAfter: Number(r.balance_after),
        reference: r.reference, description: r.description, createdAt: r.created_at
      })),
      topups: (topups.results || []).map((r) => ({
        id: r.id, amount: Number(r.amount), requestReference: r.request_reference,
        providerReference: r.provider_reference || "", status: r.status, createdAt: r.created_at,
        submittedAt: r.submitted_at, reviewedAt: r.reviewed_at, reviewNote: r.review_note || ""
      })),
      orders: (orders.results || []).map(publicWalletOrder)
    }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

async function createTopupRequest(request, env, headers) {
  try {
    const user = await readToken(request, env), body = await readJson(request);
    await requireApprovedAccount(user, env);
    const amount = Number(body.amount);
    if (!Number.isSafeInteger(amount) || amount < 50 || amount > 100000) {
      throw new ApiError(400, "INVALID_TOPUP_AMOUNT", "Enter a whole-Dalasi top-up from D50 to D100,000.");
    }
    const now = Math.floor(Date.now() / 1000), id = randomHex(16);
    const requestReference = "414T-" + randomHex(5).toUpperCase();
    await ensureWallet(user.id, env, now);
    await env.DB.prepare(
      "INSERT INTO topup_requests (id,user_id,amount,request_reference,provider_reference,status,created_at,submitted_at) VALUES (?,?,?,?,NULL,'awaiting_payment',?,NULL)"
    ).bind(id, user.id, amount, requestReference, now).run();
    return json({ ok: true, topup: { id, amount, requestReference, status: "awaiting_payment", createdAt: now }, message: "Top-up request created. Submit the SquashberryPay transaction reference after payment; the wallet is credited only after an administrator verifies it." }, 201, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

async function submitTopupReference(request, env, headers, id) {
  try {
    const user = await readToken(request, env), body = await readJson(request);
    await requireApprovedAccount(user, env);
    const providerReference = typeof body.providerReference === "string" ? body.providerReference.trim().slice(0, 120) : "";
    if (providerReference.length < 3) throw new ApiError(400, "INVALID_PAYMENT_REFERENCE", "Enter the SquashberryPay transaction reference shown for the completed payment.");
    const now = Math.floor(Date.now() / 1000);
    let result;
    try {
      result = await env.DB.prepare(
        "UPDATE topup_requests SET provider_reference=?,status='pending',submitted_at=? WHERE id=? AND user_id=? AND status='awaiting_payment'"
      ).bind(providerReference, now, id, user.id).run();
    } catch (error) {
      if (String(error && error.message || "").toLowerCase().includes("unique")) {
        throw new ApiError(409, "PAYMENT_REFERENCE_ALREADY_USED", "That provider transaction reference has already been submitted for another request.");
      }
      throw error;
    }
    if (!result.meta || result.meta.changes !== 1) throw new ApiError(409, "TOPUP_NOT_AWAITING_REFERENCE", "This top-up request is not awaiting a payment reference. Refresh your wallet and check its current status.");
    return json({ ok: true, status: "pending", message: "Payment reference submitted for review. Wallet credit is pending until SquashberryPay confirms the transaction." }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

async function deviceEncryptionKey(env, usage) {
  const secret = env.DEVICE_DATA_ENCRYPTION_KEY || "";
  if (secret.length < 32) throw new ApiError(503, "DEVICE_STORAGE_NOT_CONFIGURED", "Secure device-data storage is not configured. No device order was accepted.");
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, usage || ["encrypt", "decrypt"]);
}

async function encryptDeviceIdentifier(value, env) {
  const key = await deviceEncryptionKey(env, ["encrypt"]), iv = randomBytes(12);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(value)));
  const joined = new Uint8Array(iv.length + cipher.length);
  joined.set(iv, 0);
  joined.set(cipher, iv.length);
  return base64url(joined);
}

function decodeBase64Url(value) {
  const padded = String(value).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - padded.length % 4) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function decryptDeviceIdentifier(value, env) {
  try {
    const joined = decodeBase64Url(value);
    if (joined.length < 29) throw new Error("Invalid ciphertext");
    const iv = joined.slice(0, 12), cipher = joined.slice(12);
    const key = await deviceEncryptionKey(env, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
    return decoder.decode(plain);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(503, "DEVICE_DATA_UNAVAILABLE", "Device details cannot be decrypted. Check the configured encryption secret before continuing.");
  }
}

async function createServiceOrder(request, env, headers) {
  try {
    const user = await readToken(request, env), body = await readJson(request);
    await requireApprovedAccount(user, env);
    if (body.serviceType === "imei_check") throw new ApiError(409, "LIVE_IMEI_CHECK_REQUIRED", "IMEI checks now run through the live HiCellTek lookup. Use the IMEI check form.");
    const serviceKey = body.serviceType === "unlock" ? "unlock" : "";
    const modelKey = typeof body.modelKey === "string" ? body.modelKey.trim() : "";
    const deviceModel = typeof body.deviceModel === "string" ? body.deviceModel.trim().slice(0, 120) : "";
    const requestedIdentifierKind = typeof body.identifierKind === "string" ? body.identifierKind.trim().toLowerCase() : "";
    const rawIdentifier = typeof body.identifier === "string" ? body.identifier.trim() : "";
    const identifierWithoutLabel = rawIdentifier.replace(/^(?:IMEI(?:\\s*(?:NO\\.?|NUMBER))?|SERIAL(?:\\s*(?:NO\\.?|NUMBER))?|S\\/?N|SN)\\s*[:#-]?\\s*/i, "");
    const identifier = identifierWithoutLabel.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    const identifierKind = /^\\d{14,16}$/.test(identifier) ? "imei" : requestedIdentifierKind;
    const issueDescription = typeof body.issueDescription === "string" ? body.issueDescription.trim().slice(0, 1000) : "";
    const ownershipConfirmed = body.ownershipConfirmed === true;
    const noSignalConfirmed = body.noSignalConfirmed === true;
    const fastService = serviceKey === "unlock" && body.fastService === true;

    if (!serviceKey) throw new ApiError(400, "INVALID_SERVICE", "Choose a listed iPhone service.");
    if (!Object.prototype.hasOwnProperty.call(WALLET_MODEL_PRICES, modelKey)) throw new ApiError(400, "INVALID_MODEL_PRICE", "Choose a model band from the published price list.");
    if (deviceModel.length < 2) throw new ApiError(400, "INVALID_DEVICE_MODEL", "Enter the exact device model.");
    if (!["serial", "imei"].includes(identifierKind)) throw new ApiError(400, "INVALID_IDENTIFIER_KIND", "Choose serial number or IMEI.");
    if (identifierKind === "imei" && !/^\d{14,16}$/.test(identifier)) throw new ApiError(400, "INVALID_DEVICE_IDENTIFIER", "The IMEI format is invalid.");
    if (identifierKind === "serial" && !/^[A-Z0-9]{6,64}$/.test(identifier)) throw new ApiError(400, "INVALID_DEVICE_IDENTIFIER", "The serial number format is invalid.");
    if (issueDescription.length < 3) throw new ApiError(400, "ISSUE_DESCRIPTION_REQUIRED", "Describe the device issue or service request.");
    if (!ownershipConfirmed) throw new ApiError(400, "DEVICE_AUTHORIZATION_REQUIRED", "Confirm that you own the device or are authorised by its owner.");
    if (serviceKey === "unlock" && !noSignalConfirmed) throw new ApiError(400, "SERVICE_LIMITS_NOT_CONFIRMED", "Confirm the listed Wi-Fi-only / no-signal service limitation.");
    if (serviceKey === "imei_check" && body.fastService === true) throw new ApiError(400, "FAST_SERVICE_NOT_APPLICABLE", "Fast service is an add-on for unlock services only.");

    const now = Math.floor(Date.now() / 1000);
    const basePrice = serviceKey === "imei_check" ? 150 : WALLET_MODEL_PRICES[modelKey];
    const fingerprint = await keyedHash("wallet-order:" + identifierKind + ":" + identifier, env);
    let checkCreditOrderId = null, checkCredit = 0;
    if (serviceKey === "unlock") {
      const completedCheck = await env.DB.prepare(
        "SELECT id FROM service_orders WHERE user_id=? AND service_key='imei_check' AND status='completed' AND check_credit_used_at IS NULL AND identifier_fingerprint=? AND created_at>=? ORDER BY created_at DESC LIMIT 1"
      ).bind(user.id, fingerprint, now - 604800).first();
      if (completedCheck) { checkCreditOrderId = completedCheck.id; checkCredit = 150; }
    }
    const amountDue = basePrice + (fastService ? 1000 : 0) - checkCredit;
    const ciphertext = await encryptDeviceIdentifier(identifier, env);
    const id = randomHex(16);
    const maskedIdentifier = "•••• •••• " + identifier.slice(-4);
    await ensureWallet(user.id, env, now);
    try {
      await env.DB.prepare(
        "INSERT INTO service_orders (id,user_id,service_key,model_key,device_model,identifier_kind,identifier_ciphertext,identifier_fingerprint,masked_identifier,issue_description,fast_service,amount_due,status,ownership_confirmed,no_signal_confirmed,check_credit_order_id,check_credit_used_at,provider_reference,admin_note,created_at,updated_at,processed_at,completed_at,reviewed_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'submitted',1,?,?,NULL,NULL,NULL,?,?,NULL,NULL,NULL)"
      ).bind(id, user.id, serviceKey, modelKey, deviceModel, identifierKind, ciphertext, fingerprint, maskedIdentifier, issueDescription, fastService ? 1 : 0, amountDue, serviceKey === "unlock" ? 1 : 0, checkCreditOrderId, now, now).run();
    } catch (error) {
      const message = String(error && error.message || "");
      if (message.includes("INSUFFICIENT_BALANCE")) throw new ApiError(409, "INSUFFICIENT_BALANCE", "Your wallet balance is not enough for this service. Top up before submitting the request.");
      if (message.includes("CHECK_CREDIT_INVALID")) throw new ApiError(409, "CHECK_CREDIT_ALREADY_USED", "The IMEI-check credit changed before the order was created. Refresh the quote and try again.");
      if (message.includes("WALLET_MISSING")) throw new ApiError(503, "WALLET_NOT_READY", "The wallet is not ready. Refresh your dashboard and try again.");
      throw error;
    }
    const wallet = await env.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(user.id).first();
    const order = await env.DB.prepare(
      "SELECT id,service_key,model_key,device_model,masked_identifier,fast_service,amount_due,status,check_credit_order_id,provider_reference,admin_note,created_at,updated_at FROM service_orders WHERE id=? AND user_id=?"
    ).bind(id, user.id).first();
    return json({ ok: true, order: publicWalletOrder(order), balance: Number(wallet ? wallet.balance : 0), message: "Service request submitted. The request is queued for manual review." + (checkCredit ? " D150 IMEI-check credit was applied." : "") }, 201, headers);
  } catch (error) { throwOrReturn(error, headers); }
}



function isValidImei(value) {
  if (typeof value !== "string" || !/^\d{15}$/.test(value)) return false;
  let sum = 0;
  for (let i = 13; i >= 0; i--) {
    let digit = Number(value[i]);
    if ((13 - i) % 2 === 0) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return (10 - (sum % 10)) % 10 === Number(value[14]);
}

async function getImeiLookupBalance(userId, env) {
  const row = await env.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(userId).first();
  return Number(row ? row.balance : 0);
}

async function failImeiLookup(requestId, userId, env, now, code, message) {
  const safeMessage = String(message || "The lookup did not complete.").slice(0, 300);
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE service_orders SET status='rejected',admin_note=?,updated_at=? WHERE id=? AND user_id=? AND status IN ('submitted','registered')"
    ).bind("HiCellTek lookup failed: " + code, now, requestId, userId),
    env.DB.prepare(
      "UPDATE imei_lookup_requests SET status='failed',result_json=NULL,error_code=?,error_message=?,updated_at=?,expires_at=? WHERE request_id=? AND user_id=? AND status='processing'"
    ).bind(code, safeMessage, now, now + 86400, requestId, userId)
  ]);
}

async function existingImeiLookupResponse(row, user, env, now, headers) {
  if (!row) return null;
  if (row.status === "processing") {
    if (now - Number(row.updated_at || row.created_at || now) > 120) {
      await failImeiLookup(row.request_id, user.id, env, now, "LOOKUP_INTERRUPTED", "The previous lookup timed out. Its D150 reservation has been refunded. Start a new lookup.");
      throw new ApiError(503, "LOOKUP_INTERRUPTED", "The previous lookup timed out and its D150 reservation has been refunded. Start a new lookup.");
    }
    throw new ApiError(409, "LOOKUP_IN_PROGRESS", "This IMEI lookup is already processing. Do not submit it again yet.");
  }
  if (row.status === "failed") {
    throw new ApiError(409, row.error_code || "LOOKUP_PREVIOUSLY_FAILED", row.error_message || "The previous lookup failed and was refunded. Start a new lookup.");
  }
  if (row.status === "completed") {
    if (row.result_json && Number(row.expires_at || 0) > now) {
      let result;
      try { result = JSON.parse(row.result_json); }
      catch (_) { throw new ApiError(503, "LOOKUP_RESULT_UNAVAILABLE", "The completed lookup result cannot be restored. Contact support before retrying."); }
      const balance = await getImeiLookupBalance(user.id, env);
      return json({
        ok: true, alreadyProcessed: true, amountCharged: 150, balance,
        result, message: "This lookup was already completed and charged. No additional wallet deduction was made."
      }, 200, headers);
    }
    throw new ApiError(409, "LOOKUP_ALREADY_COMPLETED", "This lookup was already charged. It cannot be charged again; start a new lookup to run another check.");
  }
  throw new ApiError(409, "LOOKUP_STATE_UNKNOWN", "The lookup state could not be confirmed. Refresh your wallet before retrying.");
}

async function checkImeiLookup(request, env, headers) {
  try {
    const user = await readToken(request, env);
    const body = await readJson(request);
    await requireApprovedAccount(user, env);

    const imei = typeof body.imei === "string" ? body.imei.replace(/\D/g, "") : "";
    const requestId = typeof body.requestId === "string" ? body.requestId.trim().toLowerCase() : "";
    if (!isValidImei(imei)) {
      throw new ApiError(400, "INVALID_IMEI", "Enter a valid 15-digit IMEI. The check digit does not match.");
    }
    if (!/^[a-f0-9]{32}$/.test(requestId)) {
      throw new ApiError(400, "INVALID_LOOKUP_REQUEST", "The lookup request identifier is invalid. Refresh the form and try again.");
    }
    if (body.ownershipConfirmed !== true) {
      throw new ApiError(400, "DEVICE_AUTHORIZATION_REQUIRED", "Confirm that you own this device or have permission from its owner.");
    }
    if (typeof env.HICELLTEK_API_KEY !== "string" || !env.HICELLTEK_API_KEY.trim()) {
      throw new ApiError(503, "HICELLTEK_NOT_CONFIGURED", "The live IMEI service is not configured yet. No wallet charge was made.");
    }

    const now = Math.floor(Date.now() / 1000);
    const tac = imei.slice(0, 8);
    const fingerprint = await keyedHash("wallet-order:imei:" + imei, env);
    await ensureWallet(user.id, env, now);

    // Keep only a brief result replay window; old request IDs remain reserved to stop duplicate charges.
    await env.DB.prepare(
      "UPDATE imei_lookup_requests SET result_json=NULL,updated_at=expires_at WHERE status='completed' AND expires_at<=? AND result_json IS NOT NULL"
    ).bind(now).run();

    let prior = await env.DB.prepare(
      "SELECT request_id,user_id,service_order_id,identifier_fingerprint,status,result_json,error_code,error_message,created_at,updated_at,expires_at FROM imei_lookup_requests WHERE request_id=? AND user_id=?"
    ).bind(requestId, user.id).first();
    if (prior) {
      if (prior.identifier_fingerprint !== fingerprint) {
        throw new ApiError(409, "LOOKUP_REQUEST_REUSED", "This request ID belongs to a different IMEI. Start a fresh lookup.");
      }
      const response = await existingImeiLookupResponse(prior, user, env, now, headers);
      if (response) return response;
    }

    const recent = await env.DB.prepare(
      "SELECT request_id,user_id,service_order_id,identifier_fingerprint,status,result_json,error_code,error_message,created_at,updated_at,expires_at FROM imei_lookup_requests WHERE user_id=? AND identifier_fingerprint=? AND created_at>? ORDER BY created_at DESC LIMIT 1"
    ).bind(user.id, fingerprint, now - 300).first();
    if (recent && recent.request_id !== requestId && recent.status !== "failed") {
      const response = await existingImeiLookupResponse(recent, user, env, now, headers);
      if (response) return response;
    }

    const orphanedOrder = await env.DB.prepare(
      "SELECT id FROM service_orders WHERE id=? AND user_id=? AND service_key='imei_check'"
    ).bind(requestId, user.id).first();
    if (orphanedOrder) {
      throw new ApiError(409, "LOOKUP_ALREADY_COMPLETED", "This lookup request has already used its D150 charge. Start a new lookup.");
    }

    const balance = await getImeiLookupBalance(user.id, env);
    if (balance < 150) {
      throw new ApiError(409, "INSUFFICIENT_BALANCE", "Your wallet needs at least D150 for an IMEI check.");
    }

    const ciphertext = await encryptDeviceIdentifier(imei, env);
    const maskedIdentifier = "•••• •••• " + imei.slice(-4);
    const orderInsert = env.DB.prepare(
      "INSERT INTO service_orders (id,user_id,service_key,model_key,device_model,identifier_kind,identifier_ciphertext,identifier_fingerprint,masked_identifier,issue_description,fast_service,amount_due,status,ownership_confirmed,no_signal_confirmed,check_credit_order_id,check_credit_used_at,provider_reference,admin_note,created_at,updated_at,processed_at,completed_at,reviewed_by) VALUES (?,?,'imei_check','iphone_xr','IMEI/TAC lookup','imei',?,?,?,?,0,150,'submitted',1,0,NULL,NULL,NULL,NULL,?,?,NULL,NULL,NULL)"
    ).bind(requestId, user.id, ciphertext, fingerprint, maskedIdentifier, "HiCellTek TAC lookup · " + tac, now, now);
    const lookupInsert = env.DB.prepare(
      "INSERT INTO imei_lookup_requests (request_id,user_id,service_order_id,identifier_fingerprint,tac,status,result_json,error_code,error_message,created_at,updated_at,expires_at) VALUES (?,?,?,?,?,'processing',NULL,NULL,NULL,?,?,?)"
    ).bind(requestId, user.id, requestId, fingerprint, tac, now, now, now + 120);

    try {
      await env.DB.batch([orderInsert, lookupInsert]);
    } catch (error) {
      const message = String(error && error.message || "");
      if (message.includes("INSUFFICIENT_BALANCE")) {
        throw new ApiError(409, "INSUFFICIENT_BALANCE", "Your wallet needs at least D150 for an IMEI check.");
      }
      if (message.toLowerCase().includes("unique") || message.toLowerCase().includes("constraint")) {
        prior = await env.DB.prepare(
          "SELECT request_id,user_id,service_order_id,identifier_fingerprint,status,result_json,error_code,error_message,created_at,updated_at,expires_at FROM imei_lookup_requests WHERE request_id=? AND user_id=?"
        ).bind(requestId, user.id).first();
        if (prior) {
          if (prior.identifier_fingerprint !== fingerprint) throw new ApiError(409, "LOOKUP_REQUEST_REUSED", "This request ID belongs to a different IMEI. Start a fresh lookup.");
          const response = await existingImeiLookupResponse(prior, user, env, now, headers);
          if (response) return response;
        }
        throw new ApiError(409, "LOOKUP_IN_PROGRESS", "Another lookup for this IMEI has already been started. Refresh your wallet before trying again.");
      }
      throw error;
    }

    let providerResponse, providerData;
    try {
      providerResponse = await fetch("https://imei.hicelltek.com/api/v1/tac/lookup", {
        method: "POST",
        headers: {
          "X-Api-Key": env.HICELLTEK_API_KEY,
          "Content-Type": "application/json",
          "Accept": "application/json"
        },
        body: JSON.stringify({ query: tac, lang: "en" }),
        signal: AbortSignal.timeout(15000)
      });
      if (!providerResponse.ok) {
        if (providerResponse.status === 401) throw new ApiError(503, "HICELLTEK_AUTH_FAILED", "HiCellTek rejected the API key. Your D150 has been refunded.");
        if (providerResponse.status === 429) throw new ApiError(503, "HICELLTEK_QUOTA_EXCEEDED", "HiCellTek's lookup quota or rate limit was reached. Your D150 has been refunded.");
        if (providerResponse.status === 422) throw new ApiError(502, "HICELLTEK_INVALID_RESPONSE", "HiCellTek rejected the TAC request. Your D150 has been refunded.");
        throw new ApiError(503, "HICELLTEK_UNAVAILABLE", "HiCellTek is temporarily unavailable. Your D150 has been refunded.");
      }
      providerData = await providerResponse.json();
      if (!providerData || typeof providerData.found !== "boolean") {
        throw new ApiError(502, "HICELLTEK_INVALID_RESPONSE", "HiCellTek returned an invalid lookup response. Your D150 has been refunded.");
      }
    } catch (error) {
      const code = error instanceof ApiError ? error.code : "HICELLTEK_NETWORK_ERROR";
      const message = error instanceof ApiError ? error.message : "HiCellTek could not be reached. Your D150 has been refunded.";
      await failImeiLookup(requestId, user.id, env, Math.floor(Date.now() / 1000), code, message);
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, code, message);
    }

    const brandName = providerData.brand && typeof providerData.brand === "object"
      ? String(providerData.brand.name || "").slice(0, 100)
      : String(providerData.brand || "").slice(0, 100);
    const result = {
      found: providerData.found === true,
      tac: /^\d{8}$/.test(String(providerData.tac || "")) ? String(providerData.tac) : tac,
      brand: brandName,
      model: String(providerData.model || providerData.marketing_name || "").slice(0, 160),
      modelInfo: String(providerData.model_info || providerData.modelInfo || "").slice(0, 120),
      year: providerData.year == null ? "" : String(providerData.year).slice(0, 20),
      chipset: providerData.chipset == null ? "" : String(providerData.chipset).slice(0, 160)
    };
    const deviceModel = result.found
      ? [result.brand, result.model].filter(Boolean).join(" ").slice(0, 120) || "Device identified by TAC"
      : "TAC not found in HiCellTek database";
    const completedAt = Math.floor(Date.now() / 1000);
    const finalised = await env.DB.batch([
      env.DB.prepare(
        "UPDATE service_orders SET device_model=?,status='completed',provider_reference=?,processed_at=?,completed_at=?,updated_at=? WHERE id=? AND user_id=? AND status='submitted' AND EXISTS (SELECT 1 FROM imei_lookup_requests WHERE request_id=? AND user_id=? AND status='processing')"
      ).bind(deviceModel, "HiCellTek TAC " + tac, completedAt, completedAt, completedAt, requestId, user.id, requestId, user.id),
      env.DB.prepare(
        "UPDATE imei_lookup_requests SET status='completed',result_json=?,error_code=NULL,error_message=NULL,updated_at=?,expires_at=? WHERE request_id=? AND user_id=? AND status='processing'"
      ).bind(JSON.stringify(result), completedAt, completedAt + 300, requestId, user.id)
    ]);
    if (!finalised[0] || !finalised[0].meta || finalised[0].meta.changes !== 1 ||
        !finalised[1] || !finalised[1].meta || finalised[1].meta.changes !== 1) {
      throw new ApiError(409, "LOOKUP_RESERVATION_EXPIRED", "The lookup reservation changed before completion. Refresh your wallet and check its activity before retrying.");
    }

    const wallet = await getImeiLookupBalance(user.id, env);
    const orderRow = await env.DB.prepare(
      "SELECT id,service_key,model_key,device_model,masked_identifier,fast_service,amount_due,status,check_credit_order_id,provider_reference,admin_note,created_at,updated_at FROM service_orders WHERE id=? AND user_id=?"
    ).bind(requestId, user.id).first();
    return json({
      ok: true, alreadyProcessed: false, amountCharged: 150, balance: wallet,
      result, order: publicWalletOrder(orderRow),
      message: result.found
        ? "IMEI lookup completed successfully. D150 was deducted from your wallet."
        : "The TAC was not found in HiCellTek's database. The lookup completed and D150 was deducted."
    }, 200, headers);
  } catch (error) {
    throwOrReturn(error, headers);
  }
}

async function listAdminUsers(request, env, headers) {
  try {
    const admin=await requireAdmin(request,env),url=new URL(request.url);
    const q=String(url.searchParams.get("q")||"").trim().slice(0,80),like="%"+q+"%",status=String(url.searchParams.get("status")||"all");
    if(!["all","active","inactive","deleted"].includes(status))throw new ApiError(400,"INVALID_USER_FILTER","Choose a valid account filter.");
    const result=await env.DB.prepare(
      `SELECT u.id,u.full_name,u.email,u.email_verified,u.account_active,u.account_status_note,u.account_status_updated_at,u.created_at,u.deleted_at,u.deleted_note,
        (SELECT v.status FROM verification_submissions v WHERE v.user_id=u.id ORDER BY v.submitted_at DESC LIMIT 1) AS verification_status,
        COALESCE(w.balance,0) AS wallet_balance,
        (SELECT COUNT(*) FROM service_orders o WHERE o.user_id=u.id) AS order_count,
        (SELECT COUNT(*) FROM topup_requests t WHERE t.user_id=u.id) AS topup_count
       FROM users u LEFT JOIN wallets w ON w.user_id=u.id
       WHERE (?='' OR u.email LIKE ? OR u.full_name LIKE ?)
        AND (?='all' OR (?='deleted' AND u.deleted_at IS NOT NULL) OR (?='inactive' AND u.deleted_at IS NULL AND u.account_active=0) OR (?='active' AND u.deleted_at IS NULL AND u.account_active=1))
       ORDER BY CASE WHEN u.deleted_at IS NOT NULL THEN 2 WHEN u.account_active=0 THEN 1 ELSE 0 END,u.created_at DESC LIMIT 100`
    ).bind(q,like,like,status,status,status,status).all();
    return json({ok:true,adminEmail:admin.email,users:(result.results||[]).map(u=>({
      id:u.id,fullName:u.full_name,email:u.email,emailVerified:Boolean(u.email_verified),
      accountActive:Number(u.account_active)===1&&!u.deleted_at,deleted:Boolean(!!u.deleted_at),deletedAt:u.deleted_at,
      deletedNote:u.deleted_note||"",accountStatusNote:u.account_status_note||"",accountStatusUpdatedAt:u.account_status_updated_at,
      createdAt:u.created_at,verificationStatus:u.verification_status||"not_submitted",walletBalance:Number(u.wallet_balance||0),
      orderCount:Number(u.order_count||0),topupCount:Number(u.topup_count||0)
    }))},200,headers);
  }catch(error){throwOrReturn(error,headers);}
}
async function getAdminUserDetails(request,env,headers,id){
  try{
    await requireAdmin(request,env);
    const user=await env.DB.prepare(
      `SELECT u.id,u.full_name,u.email,u.email_verified,u.created_at,u.account_active,u.account_status_note,
        u.account_status_updated_at,u.account_status_updated_by,u.deleted_at,u.deleted_by,u.deleted_note,
        COALESCE(w.balance,0) AS wallet_balance
       FROM users u LEFT JOIN wallets w ON w.user_id=u.id WHERE u.id=?`
    ).bind(id).first();
    if(!user)throw new ApiError(404,"USER_NOT_FOUND","That member account could not be found.");
    const [verification,orders,topups,transactions,tickets]=await Promise.all([
      env.DB.prepare("SELECT id,legal_name,country,applicant_type,status,review_note,submitted_at,reviewed_at,reviewed_by FROM verification_submissions WHERE user_id=? ORDER BY submitted_at DESC LIMIT 20").bind(id).all(),
      env.DB.prepare("SELECT id,service_key,model_key,device_model,masked_identifier,amount_due,status,provider_reference,admin_note,created_at,updated_at FROM service_orders WHERE user_id=? ORDER BY created_at DESC LIMIT 30").bind(id).all(),
      env.DB.prepare("SELECT id,amount,request_reference,provider_reference,status,created_at,submitted_at,reviewed_at,review_note FROM topup_requests WHERE user_id=? ORDER BY created_at DESC LIMIT 30").bind(id).all(),
      env.DB.prepare("SELECT id,kind,amount,balance_after,reference,description,created_at,created_by FROM wallet_transactions WHERE user_id=? ORDER BY created_at DESC LIMIT 40").bind(id).all(),
      env.DB.prepare("SELECT id,subject,status,created_at,updated_at FROM support_tickets WHERE user_id=? ORDER BY updated_at DESC LIMIT 20").bind(id).all()
    ]);
    return json({ok:true,user:{
      id:user.id,fullName:user.full_name,email:user.email,emailVerified:Boolean(user.email_verified),createdAt:user.created_at,
      accountActive:Number(user.account_active)===1&&!user.deleted_at,deleted:Boolean(user.deleted_at),deletedAt:user.deleted_at,deletedBy:user.deleted_by||"",
      deletedNote:user.deleted_note||"",accountStatusNote:user.account_status_note||"",accountStatusUpdatedAt:user.account_status_updated_at,
      accountStatusUpdatedBy:user.account_status_updated_by||"",walletBalance:Number(user.wallet_balance||0)
    },history:{
      verification:(verification.results||[]).map(v=>({id:v.id,legalName:v.legal_name,country:v.country,applicantType:v.applicant_type,status:v.status,reviewNote:v.review_note||"",submittedAt:v.submitted_at,reviewedAt:v.reviewed_at,reviewedBy:v.reviewed_by||""})),
      orders:(orders.results||[]).map(o=>({id:o.id,serviceKey:o.service_key,modelKey:o.model_key,deviceModel:o.device_model,maskedIdentifier:o.masked_identifier,amountDue:Number(o.amount_due),status:o.status,providerReference:o.provider_reference||"",adminNote:o.admin_note||"",createdAt:o.created_at,updatedAt:o.updated_at})),
      topups:(topups.results||[]).map(t=>({id:t.id,amount:Number(t.amount),requestReference:t.request_reference,providerReference:t.provider_reference||"",status:t.status,createdAt:t.created_at,submittedAt:t.submitted_at,reviewedAt:t.reviewed_at,reviewNote:t.review_note||""})),
      walletTransactions:(transactions.results||[]).map(t=>({id:t.id,kind:t.kind,amount:Number(t.amount),balanceAfter:Number(t.balance_after),reference:t.reference,description:t.description,createdAt:t.created_at,createdBy:t.created_by||""})),
      supportTickets:(tickets.results||[]).map(t=>({id:t.id,subject:t.subject,status:t.status,createdAt:t.created_at,updatedAt:t.updated_at}))
    }},200,headers);
  }catch(error){throwOrReturn(error,headers);}
}
async function updateAdminUserProfile(request,env,headers,id){
  try{
    const admin=await requireAdmin(request,env),body=await readJson(request),fullName=typeof body.fullName==="string"?body.fullName.trim():"",email=typeof body.email==="string"?body.email.trim().toLowerCase():"";
    if(fullName.length<2||fullName.length>120)throw new ApiError(400,"INVALID_NAME","Enter a name between 2 and 120 characters.");
    if(!validEmail(email))throw new ApiError(400,"INVALID_EMAIL","Enter a valid email address.");
    const target=await env.DB.prepare("SELECT id,email,deleted_at FROM users WHERE id=?").bind(id).first();
    if(!target)throw new ApiError(404,"USER_NOT_FOUND","That member account could not be found.");
    if(isAdminEmail(target.email,env)&&email!==target.email.toLowerCase())throw new ApiError(403,"ADMIN_ACCOUNT_PROTECTED","The configured administrator email cannot be changed from member management.");
    if(email!==target.email.toLowerCase()&&isAdminEmail(email,env))throw new ApiError(409,"EMAIL_ALREADY_IN_USE","That email is reserved for an administrator account.");
    const changedEmail=email!==target.email.toLowerCase(),now=Math.floor(Date.now()/1000);
    const update=await env.DB.prepare("UPDATE users SET full_name=?,email=?,email_verified=1,auth_version=auth_version+CASE WHEN lower(email)<>? THEN 1 ELSE 0 END WHERE id=?").bind(fullName,email,email,id).run();
    if(!update.meta||update.meta.changes!==1)throw new ApiError(409,"PROFILE_UPDATE_CONFLICT","The member profile could not be updated.");
    await env.DB.prepare("INSERT INTO admin_audit_log (id,actor_email,action,target_user_id,details,created_at) VALUES (?,?,?,?,?,?)").bind(randomHex(16),admin.email,"user_profile_updated",id,"email_changed="+changedEmail+"; name_updated=true",now).run();
    return json({ok:true,message:changedEmail?"Member profile updated. The new email can be used immediately; existing sessions were revoked.":"Member profile updated.",emailChanged:changedEmail},200,headers);
  }catch(error){if(String(error&&error.message||"").toLowerCase().includes("unique"))throw new ApiError(409,"EMAIL_ALREADY_IN_USE","That email address is already used by another account.");throwOrReturn(error,headers);}
}
async function updateAdminUserStatus(request,env,headers,id){
  try{
    const admin=await requireAdmin(request,env),body=await readJson(request);
    if(typeof body.active!=="boolean")throw new ApiError(400,"INVALID_ACCOUNT_STATUS","Choose whether the account should be active or deactivated.");
    const target=await env.DB.prepare("SELECT id,email,account_active,deleted_at FROM users WHERE id=?").bind(id).first();
    if(!target)throw new ApiError(404,"USER_NOT_FOUND","That user account could not be found.");
    if(target.deleted_at)throw new ApiError(409,"ACCOUNT_DELETED","Restore this deleted account before changing its active status.");
    if(!body.active&&isAdminEmail(target.email,env))throw new ApiError(403,"ADMIN_ACCOUNT_PROTECTED","An administrator account cannot be deactivated from user management.");
    const note=typeof body.note==="string"?body.note.trim().slice(0,500):"",now=Math.floor(Date.now()/1000);
    const result=await env.DB.prepare("UPDATE users SET account_active=?,account_status_note=?,account_status_updated_at=?,account_status_updated_by=?,auth_version=auth_version+1 WHERE id=?").bind(body.active?1:0,note,now,admin.email,id).run();
    if(!result.meta||result.meta.changes!==1)throw new ApiError(409,"ACCOUNT_STATUS_CONFLICT","The account status could not be changed. Refresh and try again.");
    await env.DB.prepare("INSERT INTO admin_audit_log (id,actor_email,action,target_user_id,details,created_at) VALUES (?,?,?,?,?,?)").bind(randomHex(16),admin.email,body.active?"user_activated":"user_deactivated",id,note,now).run();
    return json({ok:true,user:{id:target.id,email:target.email,active:body.active},message:body.active?"User account activated.":"User account deactivated. All existing sessions have been revoked."},200,headers);
  }catch(error){throwOrReturn(error,headers);}
}
async function deleteAdminUser(request,env,headers,id){
  try{
    const admin=await requireAdmin(request,env),body=await readJson(request),note=typeof body.note==="string"?body.note.trim().slice(0,500):"Deleted by administrator";
    const target=await env.DB.prepare("SELECT id,email,deleted_at FROM users WHERE id=?").bind(id).first();
    if(!target)throw new ApiError(404,"USER_NOT_FOUND","That member account could not be found.");
    if(isAdminEmail(target.email,env))throw new ApiError(403,"ADMIN_ACCOUNT_PROTECTED","An administrator account cannot be deleted from member management.");
    if(target.deleted_at)throw new ApiError(409,"ACCOUNT_ALREADY_DELETED","This member account is already deleted.");
    const now=Math.floor(Date.now()/1000);
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET deleted_at=?,deleted_by=?,deleted_note=?,account_active=0,auth_version=auth_version+1,account_status_note=?,account_status_updated_at=?,account_status_updated_by=? WHERE id=? AND deleted_at IS NULL").bind(now,admin.email,note,note,now,admin.email,id),
      env.DB.prepare("INSERT INTO admin_audit_log (id,actor_email,action,target_user_id,details,created_at) VALUES (?,?,?,?,?,?)").bind(randomHex(16),admin.email,"user_deleted",id,note,now)
    ]);
    return json({ok:true,message:"Member deleted from active use. Financial and service history is retained and the account can be restored."},200,headers);
  }catch(error){throwOrReturn(error,headers);}
}
async function restoreAdminUser(request,env,headers,id){
  try{
    const admin=await requireAdmin(request,env),body=await readJson(request);
    const target=await env.DB.prepare("SELECT id,email,deleted_at FROM users WHERE id=?").bind(id).first();
    if(!target)throw new ApiError(404,"USER_NOT_FOUND","That member account could not be found.");
    if(!target.deleted_at)throw new ApiError(409,"ACCOUNT_NOT_DELETED","This member account is not deleted.");
    const note=typeof body.note==="string"?body.note.trim().slice(0,500):"Restored by administrator",now=Math.floor(Date.now()/1000);
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET deleted_at=NULL,deleted_by=NULL,deleted_note='',account_active=1,account_status_note=?,account_status_updated_at=?,account_status_updated_by=?,auth_version=auth_version+1 WHERE id=? AND deleted_at IS NOT NULL").bind(note,now,admin.email,id),
      env.DB.prepare("INSERT INTO admin_audit_log (id,actor_email,action,target_user_id,details,created_at) VALUES (?,?,?,?,?,?)").bind(randomHex(16),admin.email,"user_restored",id,note,now)
    ]);
    return json({ok:true,message:"Member account restored. The member can sign in again immediately."},200,headers);
  }catch(error){throwOrReturn(error,headers);}
}
async function adjustAdminUserWallet(request,env,headers,id){
  try{
    const admin=await requireAdmin(request,env),body=await readJson(request),amount=Number(body.amount),reason=typeof body.reason==="string"?body.reason.trim().slice(0,250):"";
    if(!Number.isSafeInteger(amount)||amount===0||Math.abs(amount)>1000000)throw new ApiError(400,"INVALID_WALLET_ADJUSTMENT","Enter a whole-number adjustment between -1,000,000 and 1,000,000.");
    if(reason.length<3)throw new ApiError(400,"WALLET_REASON_REQUIRED","Enter a reason for the wallet adjustment.");
    const target=await env.DB.prepare("SELECT id,deleted_at FROM users WHERE id=?").bind(id).first();
    if(!target)throw new ApiError(404,"USER_NOT_FOUND","That member account could not be found.");
    if(target.deleted_at)throw new ApiError(409,"ACCOUNT_DELETED","Restore the member account before adjusting its wallet.");
    const now=Math.floor(Date.now()/1000),reference="admin-adjustment:"+randomHex(16),txId=randomHex(16),auditId=randomHex(16);
    await env.DB.prepare("INSERT OR IGNORE INTO wallets (user_id,balance,created_at,updated_at) VALUES (?,0,?,?)").bind(id,now,now).run();
    const results=await env.DB.batch([
      env.DB.prepare("UPDATE wallets SET balance=balance+?,updated_at=? WHERE user_id=? AND balance+?>=0 AND balance+?<=100000000").bind(amount,now,id,amount,amount),
      env.DB.prepare("INSERT INTO wallet_transactions (id,user_id,kind,amount,balance_after,reference,description,created_at,created_by) SELECT ?,user_id,'adjustment',?,balance,?,?,?,? FROM wallets WHERE user_id=? AND changes()=1").bind(txId,amount,reference,reason,now,admin.email,id),
      env.DB.prepare("INSERT INTO admin_audit_log (id,actor_email,action,target_user_id,details,created_at) SELECT ?,?,?,?, ?,? WHERE changes()=1").bind(auditId,admin.email,"wallet_adjustment",id,"amount="+amount+"; reason="+reason,now)
    ]);
    if(!results[0].meta||results[0].meta.changes!==1)throw new ApiError(409,"WALLET_BALANCE_LIMIT","The adjustment would make the wallet negative or exceed the permitted balance.");
    const wallet=await env.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(id).first();
    return json({ok:true,balance:Number(wallet.balance),message:"Wallet adjustment saved to the transaction ledger."},200,headers);
  }catch(error){throwOrReturn(error,headers);}
}
async function setAdminUserPassword(request,env,headers,id){
  try{
    const admin=await requireAdmin(request,env),body=await readJson(request),password=typeof body.password==="string"?body.password:"";
    if(password.length<12||password.length>128)throw new ApiError(400,"INVALID_PASSWORD","Use a password between 12 and 128 characters.");
    const user=await env.DB.prepare("SELECT id,email FROM users WHERE id=?").bind(id).first();
    if(!user)throw new ApiError(404,"USER_NOT_FOUND","That member account could not be found.");
    if(isAdminEmail(user.email,env))throw new ApiError(403,"ADMIN_ACCOUNT_PROTECTED","Use the private administrator recovery process for this account.");
    const salt=randomHex(16),passwordHash=await createPasswordHash(password,salt),now=Math.floor(Date.now()/1000);
    const update=await env.DB.prepare("UPDATE users SET password_salt=?,password_hash=?,auth_version=auth_version+1 WHERE id=?").bind(salt,passwordHash,id).run();
    if(!update.meta||update.meta.changes!==1)throw new ApiError(409,"PASSWORD_UPDATE_CONFLICT","The member password could not be changed.");
    await env.DB.prepare("INSERT INTO admin_audit_log (id,actor_email,action,target_user_id,details,created_at) VALUES (?,?,?,?,?,?)").bind(randomHex(16),admin.email,"member_password_changed",id,"Password reset by administrator; all sessions revoked.",now).run();
    return json({ok:true,message:"The member password was changed and all existing sessions were revoked."},200,headers);
  }catch(error){throwOrReturn(error,headers);}
}
async function listAdminSecurityEvents(request,env,headers){
  try{
    await requireAdmin(request,env);
    const result=await env.DB.prepare("SELECT action,outcome,reason,ip_hash,email_hash,country,asn,created_at FROM auth_security_events ORDER BY created_at DESC LIMIT 100").all();
    return json({ok:true,events:(result.results||[]).map(x=>({action:x.action,outcome:x.outcome,reason:x.reason,ipFingerprint:String(x.ip_hash||"").slice(0,12),accountFingerprint:String(x.email_hash||"").slice(0,12),countryCode:x.country||"XX",asn:x.asn||"",createdAt:x.created_at}))},200,headers);
  }catch(error){throwOrReturn(error,headers);}
}
async function bootstrapFirstAdmin(request,env,headers){
  try{
    const body=await readJson(request),email=typeof body.email==="string"?body.email.trim().toLowerCase():"",fullName=typeof body.fullName==="string"?body.fullName.trim():"",password=typeof body.password==="string"?body.password:"",token=typeof body.token==="string"?body.token.trim():"";
    await verifyBrowserChallenge(request,env,body,"admin_bootstrap");
    if(!validEmail(email)||!isAdminEmail(email,env))throw new ApiError(403,"ADMIN_BOOTSTRAP_EMAIL","Use the administrator email configured for this service.");
    if(fullName.length<2||fullName.length>120||password.length<12||password.length>128||!/^[a-f0-9]{64}$/i.test(token))throw new ApiError(400,"INVALID_BOOTSTRAP_DETAILS","Enter your name, the private setup token, and a password of at least 12 characters.");
    const configuredAdmins=(env.ADMIN_EMAILS||"").split(",").map((value)=>value.trim().toLowerCase()).filter(Boolean);
    if(!configuredAdmins.length)throw new ApiError(503,"ADMIN_NOT_CONFIGURED","No administrator email is configured for this service.");
    const marks=configuredAdmins.map(()=>"?").join(",");
    const existingAdmin=await env.DB.prepare("SELECT id FROM users WHERE lower(email) IN ("+marks+") LIMIT 1").bind(...configuredAdmins).first();
    if(existingAdmin)throw new ApiError(409,"ADMIN_ALREADY_INITIALISED","The configured administrator account already exists. Sign in instead.");
    const tokenHash=await sha256Hex("414unlock-admin-bootstrap:"+token),now=Math.floor(Date.now()/1000);
    const bootstrap=await env.DB.prepare("SELECT id FROM admin_bootstrap_tokens WHERE token_hash=? AND used_at IS NULL AND expires_at>?").bind(tokenHash,now).first();
    if(!bootstrap)throw new ApiError(403,"INVALID_BOOTSTRAP_TOKEN","The private setup link is invalid or expired. Request a new setup link.");
    const id=randomHex(16),salt=randomHex(16),passwordHash=await createPasswordHash(password,salt);
    const results=await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id,full_name,email,password_salt,password_hash,email_verified,created_at,account_active) SELECT ?,?,?,?,?,1,?,1 WHERE NOT EXISTS(SELECT 1 FROM users WHERE lower(email) IN ("+marks+")) AND EXISTS(SELECT 1 FROM admin_bootstrap_tokens WHERE id=? AND used_at IS NULL AND expires_at>?)").bind(id,fullName,email,salt,passwordHash,now,...configuredAdmins,bootstrap.id,now),
      env.DB.prepare("INSERT OR IGNORE INTO wallets (user_id,balance,created_at,updated_at) SELECT id,0,?,? FROM users WHERE id=?").bind(now,now,id),
      env.DB.prepare("UPDATE admin_bootstrap_tokens SET used_at=? WHERE id=? AND used_at IS NULL AND EXISTS(SELECT 1 FROM users WHERE id=?)").bind(now,bootstrap.id,id),
      env.DB.prepare("INSERT INTO admin_audit_log (id,actor_email,action,target_user_id,details,created_at) SELECT ?,?,?,?, ?,? WHERE EXISTS(SELECT 1 FROM users WHERE id=?)").bind(randomHex(16),email,"admin_bootstrap",id,"Initial administrator account created.",now,id)
    ]);
    if(!results[0].meta||results[0].meta.changes!==1)throw new ApiError(409,"ADMIN_ALREADY_INITIALISED","The initial administrator has already been created. Sign in instead.");
    const user=await env.DB.prepare("SELECT id,full_name,email,email_verified,account_active,auth_version FROM users WHERE id=?").bind(id).first();
    return json({ok:true,token:await issueToken(user,env),user:publicUser(user),message:"Administrator account created. Keep your password safe and delete this setup link."},201,headers);
  }catch(error){throwOrReturn(error,headers);}
}

async function adminQueue(request, env, headers) {
  try {
    const admin = await requireAdmin(request, env);
    const topups = await env.DB.prepare(
      "SELECT t.id,t.user_id,t.amount,t.request_reference,t.provider_reference,t.status,t.created_at,t.submitted_at,u.full_name,u.email FROM topup_requests t JOIN users u ON u.id=t.user_id WHERE t.status='pending' ORDER BY t.submitted_at ASC LIMIT 100"
    ).all();
    const orders = await env.DB.prepare(
      "SELECT o.*,u.full_name,u.email FROM service_orders o JOIN users u ON u.id=o.user_id WHERE o.status IN ('submitted','registered','processing') ORDER BY CASE o.status WHEN 'submitted' THEN 0 WHEN 'registered' THEN 1 ELSE 2 END,o.created_at ASC LIMIT 100"
    ).all();
    const safeOrders = [];
    for (const o of (orders.results || [])) {
      safeOrders.push({
        id: o.id, userId: o.user_id, fullName: o.full_name, email: o.email,
        serviceKey: o.service_key, serviceName: walletServiceName(o.service_key),
        modelKey: o.model_key, modelName: WALLET_MODEL_NAMES[o.model_key] || o.model_key,
        deviceModel: o.device_model, identifierKind: o.identifier_kind,
        identifier: await decryptDeviceIdentifier(o.identifier_ciphertext, env),
        maskedIdentifier: o.masked_identifier, issueDescription: o.issue_description,
        fastService: Boolean(o.fast_service), amountDue: Number(o.amount_due), status: o.status,
        ownershipConfirmed: Boolean(o.ownership_confirmed), noSignalConfirmed: Boolean(o.no_signal_confirmed),
        checkCreditApplied: Boolean(o.check_credit_order_id), providerReference: o.provider_reference || "",
        adminNote: o.admin_note || "", createdAt: o.created_at, updatedAt: o.updated_at,
        processedAt: o.processed_at, completedAt: o.completed_at
      });
    }
    return json({
      ok: true,
      adminEmail: admin.email,
      topups: (topups.results || []).map((t) => ({
        id: t.id, userId: t.user_id, fullName: t.full_name, email: t.email, amount: Number(t.amount),
        requestReference: t.request_reference, providerReference: t.provider_reference || "",
        status: t.status, createdAt: t.created_at, submittedAt: t.submitted_at
      })),
      orders: safeOrders
    }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

async function reviewTopup(request, env, headers, id) {
  try {
    const admin = await requireAdmin(request, env), body = await readJson(request);
    const decision = typeof body.decision === "string" ? body.decision : "";
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";
    if (!["approve", "reject"].includes(decision)) throw new ApiError(400, "INVALID_DECISION", "Choose approve or reject.");
    const current = await env.DB.prepare("SELECT id,provider_reference,status FROM topup_requests WHERE id=?").bind(id).first();
    if (!current || current.status !== "pending") throw new ApiError(409, "TOPUP_NOT_PENDING", "This top-up is no longer waiting for review.");
    if (decision === "approve" && !current.provider_reference) throw new ApiError(400, "PAYMENT_REFERENCE_REQUIRED", "A SquashberryPay transaction reference is required before approval.");
    const now = Math.floor(Date.now() / 1000), status = decision === "approve" ? "approved" : "rejected";
    const result = await env.DB.prepare(
      "UPDATE topup_requests SET status=?,reviewed_by=?,reviewed_at=?,review_note=? WHERE id=? AND status='pending'"
    ).bind(status, admin.email, now, note, id).run();
    if (!result.meta || result.meta.changes !== 1) throw new ApiError(409, "TOPUP_REVIEW_CONFLICT", "This top-up was handled by another administrator.");
    return json({ ok: true, status, credited: decision === "approve", message: decision === "approve" ? "Payment approved and wallet credited once." : "Top-up rejected; no credit was added." }, 200, headers);
  } catch (error) {
    if (String(error && error.message || "").toLowerCase().includes("unique")) throw new ApiError(409, "PAYMENT_REFERENCE_ALREADY_USED", "That SquashberryPay transaction reference is already assigned to another top-up.");
    throwOrReturn(error, headers);
  }
}

async function updateServiceOrderStatus(request, env, headers, id) {
  try {
    const admin = await requireAdmin(request, env), body = await readJson(request);
    const nextStatus = typeof body.status === "string" ? body.status.trim() : "";
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 1000) : "";
    const providerReference = typeof body.providerReference === "string" ? body.providerReference.trim().slice(0, 150) : "";
    const current = await env.DB.prepare("SELECT id,status,amount_due FROM service_orders WHERE id=?").bind(id).first();
    if (!current) throw new ApiError(404, "SERVICE_ORDER_NOT_FOUND", "The service request could not be found.");
    const transitions = {
      submitted: ["registered", "rejected"],
      registered: ["processing", "rejected"],
      processing: ["completed", "rejected"],
      completed: [],
      rejected: []
    };
    if (!(transitions[current.status] || []).includes(nextStatus)) {
      throw new ApiError(409, "INVALID_ORDER_TRANSITION", "This status change is not allowed from the current order state.");
    }
    const now = Math.floor(Date.now() / 1000);
    const result = await env.DB.prepare(
      "UPDATE service_orders SET status=?,provider_reference=CASE WHEN ?<>'' THEN ? ELSE provider_reference END,admin_note=CASE WHEN ?<>'' THEN ? ELSE admin_note END,reviewed_by=?,updated_at=?,processed_at=CASE WHEN ?='processing' THEN COALESCE(processed_at,?) ELSE processed_at END,completed_at=CASE WHEN ?='completed' THEN ? ELSE completed_at END WHERE id=? AND status=?"
    ).bind(nextStatus, providerReference, providerReference, note, note, admin.email, now, nextStatus, now, nextStatus, now, id, current.status).run();
    if (!result.meta || result.meta.changes !== 1) throw new ApiError(409, "ORDER_UPDATE_CONFLICT", "The order changed while you were updating it. Refresh the queue.");
    const refunded = nextStatus === "rejected" && ["submitted", "registered"].includes(current.status);
    return json({
      ok: true, status: nextStatus, refunded,
      message: refunded ? "Request rejected before processing. Its service charge has been returned to the customer's wallet." :
        nextStatus === "rejected" ? "Request rejected after processing had started; no automatic refund was applied." : "Service request status updated."
    }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

async function updateTrackingDiagnosis(request, env, headers) {
  try {
    const admin = await requireAdmin(request, env);
    const body = await readJson(request);
    const token = typeof body.trackingToken === "string" ? body.trackingToken.trim().toLowerCase() : "";
    if (!/^[a-f0-9]{64}$/.test(token)) {
      throw new ApiError(400, "INVALID_TRACKING_LINK", "Supply a valid customer tracking token.");
    }

    const complexity = Number(body.deviceComplexityPercent);
    const probability = Number(body.bypassProbabilityPercent);
    if (!Number.isFinite(complexity) || complexity < 0 || complexity > 100 ||
        !Number.isFinite(probability) || probability < 0 || probability > 100) {
      throw new ApiError(400, "INVALID_DIAGNOSIS", "Diagnosis percentages must be between 0 and 100.");
    }

    const row = await env.DB.prepare(
      "SELECT device_details_json FROM customer_tracking_links WHERE tracking_token=? LIMIT 1"
    ).bind(token).first();
    if (!row) throw new ApiError(404, "TRACKING_LINK_NOT_FOUND", "That customer tracking record could not be found.");

    let details = {};
    try {
      const parsed = JSON.parse(row.device_details_json || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) details = parsed;
    } catch (_) {}

    details.diagnostics = {
      ...(details.diagnostics && typeof details.diagnostics === "object" ? details.diagnostics : {}),
      deviceComplexityPercent: complexity,
      bypassProbabilityPercent: probability
    };
    // Preserve any real amount already attached to this record; never invent a price.
    const amount = [details.amountDue, details.amount_due, details.amount]
      .map(Number).find((value) => Number.isFinite(value) && value >= 0);
    if (amount !== undefined) details.amountDue = amount;
    details.progressStep = 9;
    details.progressTimeline = [
      "Payment successful",
      "Server respond...",
      "Unlocked but locked back",
      "Device complexity assessed",
      "Probability of bypass estimated",
      "Retrying bypass",
      "Cost (twice)"
    ];
    details.diagnosisUpdatedAt = Math.floor(Date.now() / 1000);

    const result = await env.DB.prepare(
      "UPDATE customer_tracking_links SET device_details_json=?,updated_at=? WHERE tracking_token=?"
    ).bind(JSON.stringify(details), details.diagnosisUpdatedAt, token).run();
    if (!result.success) throw new ApiError(500, "DIAGNOSIS_SAVE_FAILED", "The device diagnosis could not be saved.");

    try {
      await env.DB.prepare(
        "INSERT INTO admin_audit_log(id,actor_email,action,created_at) VALUES(?,?,?,?)"
      ).bind(randomHex(16), admin.email, "customer_tracking_diagnosis_updated", details.diagnosisUpdatedAt).run();
    } catch (_) {}

    return json({
      ok: true,
      message: "Diagnosis saved to this customer tracking record.",
      diagnostics: details.diagnostics,
      amountDue: amount === undefined ? null : amount,
      progressStep: details.progressStep
    }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

async function getPublicUnlockStatus(request, env, headers) {
  const token = (await request.text()).trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    throw new ApiError(400, "INVALID_TRACKING_LINK", "This customer tracking link is incomplete or invalid.");
  }
  const row = await env.DB.prepare(
    "SELECT device_model,identifier_kind,masked_identifier,status,status_label,status_message,device_details_json,created_at,updated_at,processed_at,completed_at FROM customer_tracking_links WHERE tracking_token=? LIMIT 1"
  ).bind(token.toLowerCase()).first();
  if (!row) throw new ApiError(404, "TRACKING_LINK_NOT_FOUND", "This customer tracking link could not be found. Please contact 414Unlock.");
  let deviceDetails = {};
  try {
    const parsed = JSON.parse(row.device_details_json || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) deviceDetails = parsed;
  } catch (_) { deviceDetails = {}; }
  return json({ ok: true, order: {
    deviceModel: row.device_model,
    identifierKind: row.identifier_kind,
    maskedIdentifier: row.masked_identifier,
    status: row.status,
    statusLabel: row.status_label,
    statusMessage: row.status_message,
    deviceDetails,
    amountDue: deviceDetails.amountDue ?? deviceDetails.amount_due ?? deviceDetails.amount ?? null,
    diagnostics: deviceDetails.diagnostics || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    processedAt: row.processed_at,
    completedAt: row.completed_at
  } }, 200, headers);
}

async function createPaymentSession(request, env, headers) {
  try {
    const user = await readToken(request, env);
    const body = await readJson(request);
    const deviceModel = typeof body.deviceModel === "string" ? body.deviceModel.trim().slice(0, 120) : "";
    const identifierKind = typeof body.identifierKind === "string" ? body.identifierKind.trim().toLowerCase() : "";
    const rawIdentifier = typeof body.identifier === "string" ? body.identifier.trim() : "";
    const identifier = rawIdentifier.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    if (deviceModel.length < 2) throw new ApiError(400, "INVALID_DEVICE_MODEL", "A recognized device model is required.");
    if (!["serial", "imei", "udid"].includes(identifierKind)) throw new ApiError(400, "INVALID_IDENTIFIER_KIND", "Supply a supported device identifier type.");
    if (identifierKind === "imei" && !/^\d{14,16}$/.test(identifier)) throw new ApiError(400, "INVALID_DEVICE_IDENTIFIER", "The detected IMEI format is invalid.");
    if (identifierKind === "serial" && !/^[A-Z0-9]{6,64}$/.test(identifier)) throw new ApiError(400, "INVALID_DEVICE_IDENTIFIER", "The detected serial number format is invalid.");
    if (identifierKind === "udid" && !/^[A-Z0-9]{20,64}$/.test(identifier)) throw new ApiError(400, "INVALID_DEVICE_IDENTIFIER", "The detected UDID format is invalid.");
    const approved = await env.DB.prepare("SELECT id FROM verification_submissions WHERE user_id = ? AND status = 'approved' ORDER BY submitted_at DESC LIMIT 1").bind(user.id).first();
    if (!approved) throw new ApiError(403, "VERIFICATION_REQUIRED", "Complete account verification before creating a payment session.");
    const now = Math.floor(Date.now() / 1000);
    const id = randomHex(16);
    const launchToken = randomHex(24);
    const launchTokenHash = await keyedHash("payment-launch:" + launchToken, env);
    const identifierFingerprint = await keyedHash("device:" + identifierKind + ":" + identifier, env);
    const paymentReference = "414U-" + randomHex(8).toUpperCase();
    const expiresAt = now + 1800;
    const maskedIdentifier = "•••• •••• " + identifier.slice(-4);
    await env.DB.prepare("INSERT INTO payment_sessions (id,user_id,launch_token_hash,device_model,identifier_kind,identifier_fingerprint,masked_identifier,payment_reference,status,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,'pending',?,?)")
      .bind(id, user.id, launchTokenHash, deviceModel, identifierKind, identifierFingerprint, maskedIdentifier, paymentReference, now, expiresAt).run();
    return json({ ok: true, sessionId: id, launchToken, paymentReference, deviceModel, identifierKind, maskedIdentifier, status: "pending", expiresAt }, 201, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

async function findPaymentSessionByLaunch(request, env, launchToken) {
  const user = await readToken(request, env);
  if (typeof launchToken !== "string" || !/^[a-f0-9]{48}$/.test(launchToken)) throw new ApiError(400, "INVALID_PAYMENT_SESSION", "The payment session is invalid. Start again from 414Unlock.");
  const tokenHash = await keyedHash("payment-launch:" + launchToken, env);
  const row = await env.DB.prepare("SELECT id,user_id,launch_token_hash,device_model,identifier_kind,masked_identifier,payment_reference,status,created_at,expires_at,paid_at,provider_reference FROM payment_sessions WHERE launch_token_hash = ? AND user_id = ?").bind(tokenHash, user.id).first();
  if (!row) throw new ApiError(404, "PAYMENT_SESSION_NOT_FOUND", "This payment session does not belong to the signed-in account.");
  const now = Math.floor(Date.now() / 1000);
  if (row.expires_at <= now && row.status === "pending") {
    await env.DB.prepare("UPDATE payment_sessions SET status='expired' WHERE id=? AND status='pending'").bind(row.id).run();
    row.status = "expired";
  }
  return { user, row };
}

async function getPaymentSession(request, env, headers, url) {
  try {
    const { row } = await findPaymentSessionByLaunch(request, env, url.searchParams.get("launch"));
    return json({ ok: true, sessionId: row.id, paymentReference: row.payment_reference, deviceModel: row.device_model, identifierKind: row.identifier_kind, maskedIdentifier: row.masked_identifier, status: row.status, expiresAt: row.expires_at, paidAt: row.paid_at }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

async function getPaymentStatus(request, env, headers, url) {
  try {
    const user = await readToken(request, env);
    const sessionId = url.searchParams.get("sessionId") || "";
    if (!/^[a-f0-9]{32}$/.test(sessionId)) throw new ApiError(400, "INVALID_PAYMENT_SESSION", "The payment session reference is invalid.");
    const row = await env.DB.prepare("SELECT id,user_id,device_model,identifier_kind,masked_identifier,payment_reference,status,expires_at,paid_at FROM payment_sessions WHERE id=? AND user_id=?").bind(sessionId, user.id).first();
    if (!row) throw new ApiError(404, "PAYMENT_SESSION_NOT_FOUND", "The payment session was not found for this account.");
    const now = Math.floor(Date.now() / 1000);
    if (row.expires_at <= now && row.status === "pending") {
      await env.DB.prepare("UPDATE payment_sessions SET status='expired' WHERE id=? AND status='pending'").bind(row.id).run();
      row.status = "expired";
    }
    return json({ ok: true, sessionId: row.id, status: row.status, verified: row.status === "verified", paymentReference: row.payment_reference, deviceModel: row.device_model, identifierKind: row.identifier_kind, maskedIdentifier: row.masked_identifier, expiresAt: row.expires_at, paidAt: row.paid_at }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}


async function validatePaymentDevice(request, env, headers) {
  try {
    const user = await readToken(request, env);
    const body = await readJson(request);
    const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
    const identifierKind = typeof body.identifierKind === "string" ? body.identifierKind.trim().toLowerCase() : "";
    const rawIdentifier = typeof body.identifier === "string" ? body.identifier.trim() : "";
    const identifier = rawIdentifier.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    if (!/^[a-f0-9]{32}$/.test(sessionId)) throw new ApiError(400, "INVALID_PAYMENT_SESSION", "The payment session reference is invalid.");
    if (!["serial", "imei", "udid"].includes(identifierKind)) throw new ApiError(400, "INVALID_IDENTIFIER_KIND", "A supported device identifier type is required.");
    if (identifierKind === "imei" && !/^\d{14,16}$/.test(identifier)) throw new ApiError(400, "INVALID_DEVICE_IDENTIFIER", "The detected IMEI format is invalid.");
    if (identifierKind === "serial" && !/^[A-Z0-9]{6,64}$/.test(identifier)) throw new ApiError(400, "INVALID_DEVICE_IDENTIFIER", "The detected serial number format is invalid.");
    if (identifierKind === "udid" && !/^[A-Z0-9]{20,64}$/.test(identifier)) throw new ApiError(400, "INVALID_DEVICE_IDENTIFIER", "The detected UDID format is invalid.");
    const row = await env.DB.prepare("SELECT id,identifier_kind,identifier_fingerprint,device_model,status,payment_reference,masked_identifier FROM payment_sessions WHERE id=? AND user_id=?")
      .bind(sessionId, user.id).first();
    if (!row) throw new ApiError(404, "PAYMENT_SESSION_NOT_FOUND", "The payment session was not found for this account.");
    if (row.status !== "verified") throw new ApiError(409, "PAYMENT_NOT_VERIFIED", "The payment for this device session has not been verified.");
    const fingerprint = await keyedHash("device:" + identifierKind + ":" + identifier, env);
    if (identifierKind !== row.identifier_kind || !constantTimeEqual(fingerprint, row.identifier_fingerprint)) {
      throw new ApiError(403, "DEVICE_MISMATCH", "The payment is not linked to the currently connected device. Reconnect the original device or start a new session.");
    }
    return json({ ok: true, authorized: true, status: "verified", sessionId: row.id, paymentReference: row.payment_reference, deviceModel: row.device_model, identifierKind: row.identifier_kind, maskedIdentifier: row.masked_identifier }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

async function verifyPaymentCode(request, env, headers) {
  try {
    const body = await readJson(request);
    const code = typeof body.confirmationCode === "string" ? body.confirmationCode.trim() : "";
    if (code.length < 3 || code.length > 100) throw new ApiError(400, "INVALID_PAYMENT_CODE", "Enter the confirmation code SquashberryPay sent you.");
    const { user, row } = await findPaymentSessionByLaunch(request, env, body.launchToken);
    if (row.status === "verified") return json({ ok: true, verified: true, status: "verified", sessionId: row.id, paymentReference: row.payment_reference }, 200, headers);
    if (row.status === "expired") throw new ApiError(410, "PAYMENT_SESSION_EXPIRED", "This payment session has expired. Start a new session from 414Unlock.");
    const urlValue = env.SQUASHBERRYPAY_VERIFY_URL || "";
    const apiKey = env.SQUASHBERRYPAY_API_KEY || "";
    if (!urlValue || !apiKey) throw new ApiError(503, "PAYMENT_PROVIDER_NOT_CONFIGURED", "SquashberryPay code verification is not connected yet. No payment has been marked as verified.");
    let verifyUrl;
    try { verifyUrl = new URL(urlValue); } catch (_) { throw new ApiError(503, "PAYMENT_PROVIDER_NOT_CONFIGURED", "The SquashberryPay verification endpoint is not configured correctly."); }
    if (verifyUrl.protocol !== "https:") throw new ApiError(503, "PAYMENT_PROVIDER_NOT_CONFIGURED", "The SquashberryPay verification endpoint must use HTTPS.");
    const now = Math.floor(Date.now() / 1000);
    const attemptWindow = await env.DB.prepare("SELECT COUNT(*) AS total FROM payment_code_attempts WHERE payment_session_id=? AND attempted_at>?").bind(row.id, now - 900).first();
    if (Number(attemptWindow && attemptWindow.total || 0) >= 8) throw new ApiError(429, "TOO_MANY_PAYMENT_ATTEMPTS", "Too many attempts. Start a new session or contact support.");
    let providerResponse;
    try {
      providerResponse = await fetch(verifyUrl.toString(), {
        method: "POST",
        headers: { "Authorization": "Bearer " + apiKey, "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({ confirmationCode: code, reference: row.payment_reference })
      });
    } catch (_) {
      throw new ApiError(502, "PAYMENT_PROVIDER_UNAVAILABLE", "SquashberryPay could not be reached. No payment was marked as verified.");
    }
    let providerData = {};
    try { providerData = await providerResponse.json(); } catch (_) {}
    if (!providerResponse.ok) {
      await env.DB.prepare("INSERT INTO payment_code_attempts (id,payment_session_id,attempted_at,succeeded) VALUES (?,?,?,0)").bind(randomHex(12), row.id, now).run();
      if (providerResponse.status === 400 || providerResponse.status === 401 || providerResponse.status === 404) throw new ApiError(400, "PAYMENT_NOT_CONFIRMED", "SquashberryPay did not confirm a paid transaction for this payment reference.");
      throw new ApiError(502, "PAYMENT_PROVIDER_UNAVAILABLE", "Payment verification is temporarily unavailable. No payment was marked as verified.");
    }
    const providerStatus = String(providerData.status || "").toLowerCase();
    const providerReference = String(providerData.transactionId || providerData.transaction_id || providerData.providerReference || "").slice(0, 160);
    if (providerData.verified !== true || providerStatus !== "paid" || providerData.reference !== row.payment_reference || !providerReference) {
      await env.DB.prepare("INSERT INTO payment_code_attempts (id,payment_session_id,attempted_at,succeeded) VALUES (?,?,?,0)").bind(randomHex(12), row.id, now).run();
      throw new ApiError(400, "PAYMENT_NOT_CONFIRMED", "SquashberryPay did not confirm a paid transaction for this exact device payment reference.");
    }
    const updated = await env.DB.prepare("UPDATE payment_sessions SET status='verified',provider_reference=?,paid_at=? WHERE id=? AND user_id=? AND status='pending' AND expires_at>?")
      .bind(providerReference, now, row.id, user.id, now).run();
    if (!updated.meta || updated.meta.changes !== 1) throw new ApiError(409, "PAYMENT_STATE_CHANGED", "The payment session changed while verifying. Refresh its status before continuing.");
    await env.DB.prepare("INSERT INTO payment_code_attempts (id,payment_session_id,attempted_at,succeeded) VALUES (?,?,?,1)").bind(randomHex(12), row.id, now).run();
    return json({ ok: true, verified: true, status: "verified", sessionId: row.id, paymentReference: row.payment_reference, verifiedAt: now }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}



async function checkDevicePayment(request, env, headers, url) {
  try {
    const user = await readToken(request, env);
    const normalizeIdent = (kind, raw) => {
      const cleaned = String(raw || "").trim().replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
      if (!cleaned) return "";
      if (kind === "imei" && !/^\d{14,16}$/.test(cleaned)) {
        throw new ApiError(400, "INVALID_DEVICE_IDENTIFIER", "The detected IMEI format is invalid.");
      }
      if (kind === "serial" && !/^[A-Z0-9]{6,64}$/.test(cleaned)) {
        throw new ApiError(400, "INVALID_DEVICE_IDENTIFIER", "The detected serial number format is invalid.");
      }
      if (kind === "udid" && !/^[A-Z0-9]{20,64}$/.test(cleaned)) {
        throw new ApiError(400, "INVALID_DEVICE_IDENTIFIER", "The detected UDID format is invalid.");
      }
      return cleaned;
    };

    const candidates = [];
    const singleKind = String(url.searchParams.get("identifierKind") || "").trim().toLowerCase();
    const singleRaw = String(url.searchParams.get("identifier") || "").trim();
    if (singleKind || singleRaw) {
      if (!["serial", "imei", "udid"].includes(singleKind)) {
        throw new ApiError(400, "INVALID_IDENTIFIER_KIND", "Supply a supported serial, IMEI, or UDID identifier type.");
      }
      const norm = normalizeIdent(singleKind, singleRaw);
      if (!norm) {
        throw new ApiError(400, "INVALID_DEVICE_IDENTIFIER", "Supply a valid device identifier.");
      }
      candidates.push({ kind: singleKind, identifier: norm });
    }

    for (const kind of ["serial", "imei", "udid"]) {
      const val = url.searchParams.get(kind);
      if (val && val.trim()) {
        const norm = normalizeIdent(kind, val);
        if (norm && !candidates.some((c) => c.kind === kind && c.identifier === norm)) {
          candidates.push({ kind, identifier: norm });
        }
      }
    }

    if (!candidates.length) {
      throw new ApiError(400, "INVALID_IDENTIFIER_KIND", "Supply a supported serial, IMEI, or UDID identifier type.");
    }

    const activeOrderStatuses = new Set(["submitted", "registered", "processing", "completed"]);
    let latestSession = null;
    let latestOrder = null;

    for (const { kind, identifier } of candidates) {
      // 1. Check service_orders (dashboard wallet unlock orders use 'serial' or 'imei')
      if (kind === "serial" || kind === "imei") {
        const orderFp = await keyedHash("wallet-order:" + kind + ":" + identifier, env);
        const activeOrder = await env.DB.prepare(
          "SELECT id,status,device_model,created_at,updated_at FROM service_orders WHERE user_id=? AND service_key='unlock' AND identifier_kind=? AND identifier_fingerprint=? AND status IN ('submitted','registered','processing','completed') ORDER BY created_at DESC LIMIT 1"
        ).bind(user.id, kind, orderFp).first();
        if (activeOrder) {
          return json({
            ok: true,
            paid: true,
            deviceRegistered: true,
            canRetry: true,
            status: "verified",
            orderStatus: activeOrder.status,
            orderId: activeOrder.id,
            deviceModel: activeOrder.device_model,
            matchedIdentifierKind: kind,
            message: "An active paid unlock order (" + activeOrder.status + ") exists for this device on your account."
          }, 200, headers);
        }

        if (!latestOrder) {
          const anyOrder = await env.DB.prepare(
            "SELECT id,status,device_model,created_at FROM service_orders WHERE user_id=? AND service_key='unlock' AND identifier_kind=? AND identifier_fingerprint=? ORDER BY created_at DESC LIMIT 1"
          ).bind(user.id, kind, orderFp).first();
          if (anyOrder) latestOrder = { ...anyOrder, kind };
        }
      }

      // 2. Check payment_sessions (checkout payment sessions)
      const sessionFp = await keyedHash("device:" + kind + ":" + identifier, env);
      const verifiedSession = await env.DB.prepare(
        "SELECT id,status,paid_at,device_model FROM payment_sessions WHERE user_id=? AND identifier_kind=? AND identifier_fingerprint=? AND status='verified' ORDER BY paid_at DESC LIMIT 1"
      ).bind(user.id, kind, sessionFp).first();
      if (verifiedSession) {
        return json({
          ok: true,
          paid: true,
          deviceRegistered: true,
          canRetry: true,
          status: "verified",
          sessionId: verifiedSession.id,
          deviceModel: verifiedSession.device_model,
          matchedIdentifierKind: kind,
          message: "A verified payment exists for this device on your account. You can retry without paying again."
        }, 200, headers);
      }

      if (!latestSession) {
        const anySession = await env.DB.prepare(
          "SELECT id,status,created_at FROM payment_sessions WHERE user_id=? AND identifier_kind=? AND identifier_fingerprint=? ORDER BY created_at DESC LIMIT 1"
        ).bind(user.id, kind, sessionFp).first();
        if (anySession) latestSession = { ...anySession, kind };
      }
    }

    const registered = Boolean(latestOrder || latestSession);
    const fallbackStatus = latestOrder ? latestOrder.status : (latestSession ? latestSession.status : "not_found");
    return json({
      ok: true,
      paid: false,
      deviceRegistered: registered,
      canRetry: false,
      status: fallbackStatus,
      orderStatus: latestOrder ? latestOrder.status : null,
      message: latestOrder
        ? "An earlier order for this device was " + latestOrder.status + ". Submit a new unlock order before continuing."
        : (latestSession
          ? "This device has a payment session, but no verified payment was found. Complete payment or submit an unlock order on your dashboard."
          : "No paid unlock order was found for this device on your account. Register and submit an order on your dashboard.")
    }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

function normalizeIosVersion(value) {
  if (typeof value !== "string") return null;
  const input = value.trim();
  if (!/^\d{1,3}(?:\.\d{1,3}){1,3}$/.test(input)) return null;
  const parts = input.split(".").map((part) => Number(part));
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 999)) return null;
  return parts.map(String).join(".");
}

function iosVersionParts(value) {
  return value.split(".").map((part) => Number(part));
}

function compareIosVersions(left, right) {
  const a = iosVersionParts(left), b = iosVersionParts(right);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const av = a[i] || 0, bv = b[i] || 0;
    if (av < bv) return -1;
    if (av > bv) return 1;
  }
  return 0;
}

function iosVersionScore(value) {
  const parts = iosVersionParts(value);
  while (parts.length < 4) parts.push(0);
  return (((parts[0] * 1000) + parts[1]) * 1000 + parts[2]) * 1000 + parts[3];
}

function publicIosSupportRule(row) {
  return {
    id: row.id,
    matchType: row.match_type,
    version: row.version || "",
    minVersion: row.min_version || "",
    maxVersion: row.max_version || "",
    enabled: Boolean(row.enabled),
    note: row.note || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by || ""
  };
}

function resolveIosSupportRule(rows, version) {
  const exact = rows.filter((row) =>
    row.match_type === "exact" && compareIosVersions(row.version, version) === 0
  );
  if (exact.length) {
    exact.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));
    return exact[0];
  }

  const ranges = rows.filter((row) =>
    row.match_type === "range" &&
    compareIosVersions(version, row.min_version) >= 0 &&
    compareIosVersions(version, row.max_version) <= 0
  );
  ranges.sort((a, b) => {
    const widthA = iosVersionScore(a.max_version) - iosVersionScore(a.min_version);
    const widthB = iosVersionScore(b.max_version) - iosVersionScore(b.min_version);
    if (widthA !== widthB) return widthA - widthB;
    if (Boolean(a.enabled) !== Boolean(b.enabled)) return Number(Boolean(a.enabled)) - Number(Boolean(b.enabled));
    return Number(b.updated_at || 0) - Number(a.updated_at || 0);
  });
  return ranges[0] || null;
}

async function checkIosCompatibility(env, headers, url) {
  try {
    const rawVersion = url.searchParams.get("iosVersion") || url.searchParams.get("version") || "";
    const version = normalizeIosVersion(rawVersion);
    if (!version) throw new ApiError(400, "INVALID_IOS_VERSION", "Supply a valid iOS version such as 18.7 or 18.7.1.");
    const result = await env.DB.prepare(
      "SELECT id,match_type,version,min_version,max_version,enabled,note,created_at,updated_at,updated_by FROM ios_support_rules ORDER BY updated_at DESC LIMIT 500"
    ).all();
    const rule = resolveIosSupportRule(result.results || [], version);
    const allowed = Boolean(rule && rule.enabled);
    return json({
      ok: true,
      iosVersion: version,
      allowed,
      supported: allowed,
      matched: Boolean(rule),
      rule: rule ? {
        id: rule.id,
        matchType: rule.match_type,
        version: rule.version || "",
        minVersion: rule.min_version || "",
        maxVersion: rule.max_version || "",
      } : null,
      code: allowed ? "IOS_VERSION_ALLOWED" : "IOS_VERSION_UNSUPPORTED",
      message: allowed ? "This iOS version is enabled by 414Unlock." : "This phone's iOS version isn't supported."
    }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

async function listIosSupportRules(request, env, headers) {
  try {
    const admin = await requireAdmin(request, env);
    const result = await env.DB.prepare(
      "SELECT id,match_type,version,min_version,max_version,enabled,note,created_at,updated_at,updated_by FROM ios_support_rules ORDER BY updated_at DESC,created_at DESC LIMIT 500"
    ).all();
    return json({
      ok: true,
      adminEmail: admin.email,
      rules: (result.results || []).map(publicIosSupportRule)
    }, 200, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

async function saveIosSupportRule(request, env, headers) {
  try {
    const admin = await requireAdmin(request, env);
    const body = await readJson(request);
    let id = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
    if (id && !/^[a-f0-9]{32}$/.test(id)) {
      throw new ApiError(400, "INVALID_RULE_ID", "The iOS support rule identifier is invalid.");
    }
    if (!id) id = randomHex(16);

    const matchType = typeof body.matchType === "string" ? body.matchType.trim().toLowerCase() : "";
    if (!["exact", "range"].includes(matchType)) {
      throw new ApiError(400, "INVALID_MATCH_TYPE", "Choose an exact iOS version or a version range.");
    }
    if (typeof body.enabled !== "boolean") {
      throw new ApiError(400, "INVALID_ENABLED_STATE", "Choose whether this version or range is allowed.");
    }
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 250) : "";
    let version = null, minVersion = null, maxVersion = null;
    if (matchType === "exact") {
      version = normalizeIosVersion(String(body.version || ""));
      if (!version) throw new ApiError(400, "INVALID_IOS_VERSION", "Enter an exact version such as 18.7 or 18.7.1.");
    } else {
      minVersion = normalizeIosVersion(String(body.minVersion || ""));
      maxVersion = normalizeIosVersion(String(body.maxVersion || ""));
      if (!minVersion || !maxVersion) {
        throw new ApiError(400, "INVALID_IOS_RANGE", "Enter both the first and last iOS version in the range.");
      }
      if (compareIosVersions(minVersion, maxVersion) > 0) {
        throw new ApiError(400, "INVALID_IOS_RANGE", "The start version must be less than or equal to the end version.");
      }
    }

    const existing = await env.DB.prepare(
      "SELECT id FROM ios_support_rules WHERE id=?"
    ).bind(id).first();
    if (existing) {
      // Existing rules may be edited in place but not silently replaced by a different record.
    } else if (body.id) {
      throw new ApiError(404, "IOS_RULE_NOT_FOUND", "That iOS support rule no longer exists. Refresh the page and try again.");
    }

    const otherResult = await env.DB.prepare(
      "SELECT id,match_type,version,min_version,max_version FROM ios_support_rules WHERE id<>?"
    ).bind(id).all();
    for (const other of (otherResult.results || [])) {
      if (other.match_type !== matchType) continue;
      const duplicate = matchType === "exact"
        ? compareIosVersions(other.version, version) === 0
        : compareIosVersions(other.min_version, minVersion) === 0 && compareIosVersions(other.max_version, maxVersion) === 0;
      if (duplicate) {
        throw new ApiError(409, "IOS_RULE_ALREADY_EXISTS", "A rule for that exact version or range already exists. Edit its existing rule instead.");
      }
    }

    const now = Math.floor(Date.now() / 1000);
    if (existing) {
      await env.DB.prepare(
        "UPDATE ios_support_rules SET match_type=?,version=?,min_version=?,max_version=?,enabled=?,note=?,updated_at=?,updated_by=? WHERE id=?"
      ).bind(matchType, version, minVersion, maxVersion, body.enabled ? 1 : 0, note, now, admin.email, id).run();
    } else {
      await env.DB.prepare(
        "INSERT INTO ios_support_rules (id,match_type,version,min_version,max_version,enabled,note,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?)"
      ).bind(id, matchType, version, minVersion, maxVersion, body.enabled ? 1 : 0, note, now, now, admin.email).run();
    }
    const saved = await env.DB.prepare(
      "SELECT id,match_type,version,min_version,max_version,enabled,note,created_at,updated_at,updated_by FROM ios_support_rules WHERE id=?"
    ).bind(id).first();
    return json({
      ok: true,
      rule: publicIosSupportRule(saved),
      message: "iOS support rule saved. The desktop app will use the current server policy at its next check."
    }, existing ? 200 : 201, headers);
  } catch (error) { throwOrReturn(error, headers); }
}

function throwOrReturn(error, headers) {
  if (error instanceof ApiError) throw error;
  if (error instanceof Error) throw error;
  throw new ApiError(500, "INTERNAL_ERROR", "The request could not be completed.");
}

export { normalizeIosVersion, compareIosVersions, resolveIosSupportRule, hasLeadingZeroBits, isValidImei };
