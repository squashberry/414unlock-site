(function(){
"use strict";
var cfg=window.UNLOCK414_CONFIG||{},api=(cfg.API_BASE_URL||"").replace(/\/+$/,""),session=window.UNLOCK414_SESSION||null,token=session&&session.getToken?session.getToken():(localStorage.getItem("414unlock_token")||sessionStorage.getItem("414unlock_token"));
var currentTopup=null,verificationApproved=false,isUnlocker=false,accountEmail="",activeImeiRequestId=null,pendingImei="";
var prices={iphone_6:1550,iphone_7:1550,iphone_8:1550,iphone_x:1550,iphone_xr:1550,iphone_11_12:2050,iphone_13_14:2550,iphone_15:3050,iphone_16:3550};
var modelNames={iphone_6:"iPhone 5S / 6 / 6 Plus / 6S / 6S Plus / SE (1st gen)",iphone_7:"iPhone 7 / 7 Plus",iphone_8:"iPhone 8 / 8 Plus",iphone_x:"iPhone X",iphone_xr:"iPhone XR / XS / XS Max / SE (2nd and 3rd gen)",iphone_11_12:"iPhone 11 & 12 Series",iphone_13_14:"iPhone 13 & 14 Series",iphone_15:"iPhone 15 Series",iphone_16:"iPhone 16 / 16e Series"};
var serviceNames={unlock:"iPhone unlock service",imei_check:"IMEI check"};

function el(id){return document.getElementById(id);}
function fmt(n){return "GMD "+Number(n||0).toLocaleString("en-GM",{maximumFractionDigits:0});}
function normalizeDeviceIdentifier(value){return String(value||"").trim().replace(/^(?:IMEI(?:\s*(?:NO\.?|NUMBER))?|SERIAL(?:\s*(?:NO\.?|NUMBER))?|S\/?N|SN)\s*[:#-]?\s*/i,"").replace(/[^a-zA-Z0-9]/g,"").toUpperCase();}
function detectIdentifierKind(value){var compact=normalizeDeviceIdentifier(value);return /^\d{14,16}$/.test(compact)?"imei":"serial";}
function dateText(n){if(!n)return "—";try{return new Date(Number(n)*1000).toLocaleString();}catch(_){return "—";}}
function stateLabel(s){return String(s||"pending").replace(/_/g," ").replace(/\b\w/g,function(x){return x.toUpperCase();});}
function showMsg(id,txt,type){var n=el(id);if(!n)return;n.textContent=txt;n.className="portal-message show "+(type||"info");}
function hideMsg(id){var n=el(id);if(n)n.className="portal-message";}
function setBanner(txt,type,title){var n=el("system-banner");n.hidden=!txt;n.className="portal-banner "+(type||"");n.textContent="";if(title){var b=document.createElement("strong");b.textContent=title;n.appendChild(b);}var p=document.createElement("span");p.textContent=txt;n.appendChild(p);}
function authHeaders(extra){var h=Object.assign({},extra||{});if(token)h.Authorization="Bearer "+token;return h;}

async function request(path,options){
    if(!api)throw new Error("The secure backend is not connected. Wallet actions are disabled until API_BASE_URL is configured.");
    options=options||{};options.headers=authHeaders(options.headers||{});
    var r=await fetch(api+path,options);var d={};
    try{d=await r.json();}catch(_){}
    if(!r.ok){var error=new Error(d.message||d.error||("Request failed ("+r.status+")"));error.status=r.status;error.code=d.error||"";throw error;}
    return d;
}

function disableForms(disabled){
    ["topup-amount","topup-submit","service-type","model-key","exact-model","identifier-kind","device-identifier","issue-description","fast-service","no-signal-confirmed","ownership-confirmed","order-submit"].forEach(function(id){if(el(id))el(id).disabled=disabled;});
    if(el("provider-reference"))el("provider-reference").disabled=disabled;
    if(el("reference-submit"))el("reference-submit").disabled=disabled;
    if(!disabled)updateQuote();
}

function updateQuote(){
    var service=el("service-type").value,imeiMode=service==="imei_check",model=el("model-key").value,fast=el("fast-service").checked;
    var amount=imeiMode?150:(prices[model]||0)+(fast?1000:0);
    el("order-quote").textContent=fmt(amount);
    el("quote-label").textContent=imeiMode?"Live IMEI lookup":"Estimated service charge";
    el("fast-row").hidden=imeiMode;el("no-signal-row").hidden=imeiMode;
    el("no-signal-confirmed").required=!imeiMode;el("model-band-row").hidden=imeiMode;
    el("exact-model-row").hidden=imeiMode;el("issue-row").hidden=imeiMode;
    el("imei-result").hidden=true;el("model-key").required=!imeiMode;
    el("exact-model").required=!imeiMode;el("issue-description").required=!imeiMode;
    el("identifier-kind").value=imeiMode?"imei":detectIdentifierKind(el("device-identifier").value);
    el("identifier-kind").disabled=imeiMode;
    el("device-identifier").maxLength=64;el("device-identifier").minLength=1;
    el("device-identifier").removeAttribute("pattern");el("device-identifier").inputMode="text";
    el("device-identifier").placeholder=imeiMode?"Paste IMEI — spaces and hyphens are okay":"Paste or type your serial number or IMEI";
    var hint=el("identifier-hint");
    if(hint)hint.textContent=imeiMode?"Enter the 15-digit IMEI. Spaces and hyphens are accepted.":"Format is detected automatically. Spaces, hyphens and common labels are accepted.";
    if(imeiMode&&fast)el("fast-service").checked=false;
}

function setVerification(status,note){
    verificationApproved=status==="approved";
    el("verification-title").textContent=status==="approved"?"Verified account":status==="pending"?"Verification in review":status==="rejected"?"Verification needs attention":"Verification required";
    el("verification-state").textContent=stateLabel(status).toUpperCase();
    el("verification-description").textContent=status==="approved"?"Account verification is approved. Submit a service only for a device you are authorised to service.":status==="pending"?"Your application is pending review. Top-ups and orders are unavailable until it is approved.":status==="rejected"?"Your application was not approved. Review the note and contact support if you need help.":"Submit your identity or professional document for review before using paid services.";
    var verifiedBadge=el("account-verified-badge");
    if(verifiedBadge)verifiedBadge.hidden=!verificationApproved;
    if(status!=="approved"){
        setBanner((note?note+" ":"")+"Account verification must be approved before creating a top-up or service order.","","Account verification required");
    }else{
        setBanner("","","");
    }
    disableForms(!api||!verificationApproved);
    if(!api)disableForms(true);
}

function node(tag,cls,txt){var n=document.createElement(tag);if(cls)n.className=cls;if(txt!==undefined)n.textContent=String(txt);return n;}

function unlockStatusText(status){return ({submitted:"Request received",registered:"Registered",processing:"Unlock in progress",completed:"Successfully unlocked",rejected:"Unable to complete"})[status]||stateLabel(status);}
function unlockStatusTransitions(status){return ({submitted:["registered","rejected"],registered:["processing","rejected"],processing:["completed","rejected"],completed:[],rejected:[]})[status]||[];}
function renderUnlockerTools(item,main){
 var tools=node("div","unlocker-tools");
 tools.appendChild(node("p","unlocker-hint","Share a live status link with the device owner. Generating a new link invalidates the previous link."));
 var actions=node("div","unlocker-actions-row");
 var linkButton=node("button","unlocker-action","Generate customer link");
 linkButton.type="button";
 linkButton.addEventListener("click",function(){createCustomerStatusLink(item,linkButton,tools);});
 actions.appendChild(linkButton);
 var next=unlockStatusTransitions(item.status);
 if(next.length){
  var select=document.createElement("select");select.className="unlocker-status-select";select.setAttribute("aria-label","Next unlock status");
  var placeholder=document.createElement("option");placeholder.value="";placeholder.textContent="Choose next status";select.appendChild(placeholder);
  next.forEach(function(status){var option=document.createElement("option");option.value=status;option.textContent=unlockStatusText(status);select.appendChild(option);});
  var updateButton=node("button","unlocker-action unlocker-action-secondary","Update status");updateButton.type="button";updateButton.disabled=true;
  select.addEventListener("change",function(){updateButton.disabled=!select.value;});
  updateButton.addEventListener("click",function(){updateUnlockerStatus(item,select,updateButton);});
  actions.appendChild(select);actions.appendChild(updateButton);
 }
 tools.appendChild(actions);main.appendChild(tools);
}
async function createCustomerStatusLink(item,button,tools){
 var oldText=button.textContent;button.disabled=true;button.textContent="Generating…";
 try{
  var result=await request("/api/orders/"+encodeURIComponent(item.id)+"/tracking-link",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({})});
  var old=tools.querySelector(".unlocker-share");if(old)old.remove();
  var share=node("div","unlocker-share"),field=document.createElement("input");field.type="text";field.readOnly=true;field.value=result.url||"";field.setAttribute("aria-label","Customer unlock status link");
  var copy=node("button","unlocker-action unlocker-action-secondary","Copy link");copy.type="button";
  copy.addEventListener("click",async function(){
   try{if(navigator.clipboard&&navigator.clipboard.writeText){await navigator.clipboard.writeText(field.value);copy.textContent="Copied";return;}}catch(_){}
   field.focus();field.select();try{document.execCommand("copy");copy.textContent="Copied";}catch(_){copy.textContent="Select link";}
  });
  share.appendChild(field);share.appendChild(copy);share.appendChild(node("small","unlocker-expiry","Link expires "+dateText(result.expiresAt)+". A new link replaces this one."));
  tools.appendChild(share);button.textContent="Refresh customer link";
  setBanner("Customer status link created. Copy it and send it to the device owner.","success","Link ready");
 }catch(err){button.textContent=oldText;setBanner(err.message||"Could not create the customer status link.","error","Unlocker action failed");}
 finally{button.disabled=false;}
}
async function updateUnlockerStatus(item,select,button){
 var next=select.value;if(!next)return;
 var promptText=next==="completed"?"Mark this device as successfully unlocked?":next==="rejected"?"Mark this request as unable to complete? If it has not entered processing, the service charge will be refunded.":"Move this unlock request to "+unlockStatusText(next)+"?";
 if(!window.confirm(promptText))return;
 button.disabled=true;
 try{
  await request("/api/orders/"+encodeURIComponent(item.id)+"/status",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({status:next})});
  await load();setBanner(next==="completed"?"The device is now marked successfully unlocked.":"Unlock status updated to "+unlockStatusText(next)+".","success","Status updated");
 }catch(err){setBanner(err.message||"Could not update this unlock status.","error","Unlocker action failed");button.disabled=false;}
}
function renderRows(id,items,type){
    var host=el(id);host.textContent="";
    if(!items||!items.length){host.appendChild(node("div","empty-state",type==="transactions"?"No wallet activity yet.":type==="topups"?"No top-up requests yet.":"No service requests yet."));return;}
    
    items.forEach(function(item){
        var row=node("div","record-row"),main=node("div","record-main"),amount=node("div","record-amount");
        
        if(type==="transactions"){
            main.appendChild(node("strong",null,item.description||stateLabel(item.kind)));
            main.appendChild(node("p",null,dateText(item.createdAt)+" · "+stateLabel(item.kind)));
            var n=Number(item.amount||0);amount.textContent=(n>0?"+":"")+fmt(n);amount.classList.add(n>=0?"positive":"negative");
        }else if(type==="topups"){
            main.appendChild(node("strong",null,fmt(item.amount)+" · "+(item.requestReference||"Top-up")));
            main.appendChild(node("p",null,(item.providerReference?"Payment ref: "+item.providerReference+" · ":"")+"Created "+dateText(item.createdAt)));
            var state=node("span","record-state "+item.status,stateLabel(item.status));main.appendChild(state);
            if(item.status==="awaiting_payment"){
                var resume=node("button","resume-topup","Submit payment reference");resume.type="button";
                resume.addEventListener("click",function(){currentTopup=item;el("topup-ref-display").textContent=item.requestReference||"Reference unavailable";el("topup-followup").hidden=false;el("topup-followup").scrollIntoView({behavior:"smooth",block:"center"});});
                main.appendChild(resume);
            }
            amount.textContent=stateLabel(item.status);amount.classList.add("record-amount");
        }else{
            main.appendChild(node("strong",null,(item.serviceName||serviceNames[item.serviceKey]||"Service")+" · "+(item.deviceModel||modelNames[item.modelKey]||"iPhone")));
            main.appendChild(node("p",null,(item.maskedIdentifier||"Identifier protected")+" · "+dateText(item.createdAt)));
            main.appendChild(node("span","record-state "+item.status,item.serviceKey==="unlock"?unlockStatusText(item.status):stateLabel(item.status)));
            amount.textContent=fmt(item.amountDue);amount.classList.add("record-amount");
            if(isUnlocker&&item.serviceKey==="unlock")renderUnlockerTools(item,main);
        }
        row.appendChild(main);row.appendChild(amount);host.appendChild(row);
    });
}

function newImeiRequestId(){var bytes=new Uint8Array(16);if(window.crypto&&window.crypto.getRandomValues)window.crypto.getRandomValues(bytes);else for(var i=0;i<bytes.length;i++)bytes[i]=Math.floor(Math.random()*256);return Array.prototype.map.call(bytes,function(b){return b.toString(16).padStart(2,"0");}).join("");}
function validImeiInput(value){if(!/^\d{15}$/.test(value))return false;var sum=0;for(var i=13;i>=0;i--){var digit=Number(value[i]);if((13-i)%2===0){digit*=2;if(digit>9)digit-=9;}sum+=digit;}return (10-(sum%10))%10===Number(value[14]);}

try{var queuedImei=sessionStorage.getItem("414unlock_pending_imei")||"";if(validImeiInput(queuedImei))pendingImei=queuedImei;else if(queuedImei)sessionStorage.removeItem("414unlock_pending_imei");}catch(_){}

function imeiSignInUrl(){return "account.html?flow=signin"+(pendingImei?"&return=imei":"");}

function renderImeiResult(data,alreadyProcessed){
    var panel=el("imei-result"),result=data||{};
    el("imei-result-title").textContent=result.found?([result.brand,result.model].filter(Boolean).join(" ")||"Device identified"):"No TAC record found";
    el("imei-result-summary").textContent=result.found?(alreadyProcessed?"This completed result was restored. No second wallet deduction was made.":"Lookup complete. D150 was deducted from your wallet."):"HiCellTek did not find this TAC in its catalogue. The lookup completed successfully and D150 was deducted.";
    el("imei-result-brand").textContent=result.brand||"Not available";
    el("imei-result-model").textContent=result.model||"Not available";
    el("imei-result-info").textContent=result.modelInfo||"Not available";
    el("imei-result-year").textContent=result.year||"Not available";
    el("imei-result-chipset").textContent=result.chipset||"Not available";
    el("imei-result-tac").textContent=result.tac||"Not available";
    panel.hidden=false;
}

function createCheckoutUrl(){var raw=String(cfg.SQUASHBERRYPAY_TOPUP_URL||"").trim();if(!raw)return "";try{var parsed=new URL(raw);if(parsed.protocol!=="https:"||parsed.username||parsed.password)return "";return parsed.toString();}catch(_){return "";}}

async function load(){
    if(!token){location.replace(imeiSignInUrl());return;}
    if(!api){setBanner("The public website is redesigned, but the wallet/account API is not connected yet. No balance, payment or order action will be simulated.","error","Backend not configured");el("account-email").textContent="Sign in required";el("wallet-balance").textContent="Unavailable";el("verification-title").textContent="Service unavailable";el("verification-state").textContent="OFFLINE";disableForms(true);return;}
    
    var qs=new URLSearchParams(location.search);
    var requestedService=qs.get("service");if(requestedService==="unlock"||requestedService==="imei_check"){el("service-type").value=requestedService;}
    var requestedModelKey=qs.get("modelKey");if(requestedModelKey&&el("model-key")&&el("model-key").querySelector('option[value="'+CSS.escape(requestedModelKey)+'"]')){el("model-key").value=requestedModelKey;}
    var requestedModel=qs.get("model");if(requestedModel&&el("exact-model")&&!el("exact-model").value){el("exact-model").value=requestedModel.slice(0,120);}
    var requestedIdentKind=qs.get("identifierKind");if((requestedIdentKind==="serial"||requestedIdentKind==="imei")&&el("identifier-kind")){el("identifier-kind").value=requestedIdentKind;}
    updateQuote();

    try{
        var results=await Promise.all([request("/api/auth/me"),request("/api/verification/status"),request("/api/wallet/overview")]);
        var me=results[0],ver=results[1],wallet=results[2];
        isUnlocker=ver.unlocker===true;accountEmail=(me.user&&me.user.email)||"";
        el("account-email").textContent=accountEmail||"Signed in";
        el("account-name").textContent=(me.user&&me.user.fullName)||"Member account";
        
        var stats=wallet.stats||{};
        el("stat-total-orders").textContent=Number(stats.totalOrders||0).toLocaleString();
        el("stat-credits-used").textContent=fmt(stats.creditsUsed||0);
        el("stat-completed-orders").textContent=Number(stats.completedOrders||0).toLocaleString();
        el("stat-rejected-orders").textContent=Number(stats.rejectedOrders||0).toLocaleString();
        
        setVerification(ver.status||"not_submitted",ver.note||"");
        
        // Animate balance
        var balanceEl = el("wallet-balance");
        var targetBalance = wallet.balance;
        var currentBalance = 0;
        var duration = 1000;
        var start = performance.now();
        function animate(t) {
            var progress = Math.min((t - start) / duration, 1);
            var ease = 1 - Math.pow(1 - progress, 3);
            balanceEl.textContent = fmt(Math.round(ease * targetBalance));
            if (progress < 1) requestAnimationFrame(animate);
        }
        requestAnimationFrame(animate);

        renderRows("transaction-list",wallet.transactions||[],"transactions");
        renderRows("topup-list",wallet.topups||[],"topups");
        renderRows("order-list",wallet.orders||[],"orders");
        renderRows("overview-order-list",(wallet.orders||[]).slice(0,4),"orders");
    }catch(e){
        setBanner(e.message||"Could not load your secure account.","error","Account service unavailable");
        if(e.status===401||["AUTH_REQUIRED","INVALID_SESSION","SESSION_EXPIRED"].indexOf(e.code)>=0){
            if(session&&session.clear)session.clear();else{localStorage.removeItem("414unlock_token");sessionStorage.removeItem("414unlock_token");}
            location.replace(imeiSignInUrl());return;
        }
        disableForms(true);
    }
}

// Event Listeners
el("service-type").addEventListener("change",function(){activeImeiRequestId=null;if(el("service-type").value!=="imei_check"){pendingImei="";try{sessionStorage.removeItem("414unlock_pending_imei");}catch(_){}}updateQuote();});
el("device-identifier").addEventListener("input",function(){activeImeiRequestId=null;if(el("service-type").value!=="imei_check"){el("identifier-kind").value=detectIdentifierKind(this.value);}else{var current=this.value.replace(/\D/g,"");try{if(validImeiInput(current)){pendingImei=current;sessionStorage.setItem("414unlock_pending_imei",current);}else{pendingImei="";sessionStorage.removeItem("414unlock_pending_imei");}}catch(_){}}});
el("model-key").addEventListener("change",updateQuote);el("fast-service").addEventListener("change",updateQuote);

el("logout-link").addEventListener("click",function(){if(session&&session.clear)session.clear();else{localStorage.removeItem("414unlock_token");sessionStorage.removeItem("414unlock_token");localStorage.removeItem("414unlock_flow");sessionStorage.removeItem("414unlock_flow");}});
el("refresh-wallet").addEventListener("click",function(){load();});
el("overview-history-link").addEventListener("click",function(){document.querySelector('#tabs button[data-v="history"]').click();});

// Top-up Form
el("topup-form").addEventListener("submit",async function(e){
    e.preventDefault();hideMsg("topup-message");
    if(!verificationApproved)return showMsg("topup-message","Account verification must be approved before top-ups are created.","error");
    var amount=Number(el("topup-amount").value);
    if(!Number.isInteger(amount)||amount<50||amount>100000)return showMsg("topup-message","Enter a whole-Dalasi amount between D50 and D100,000.","error");
    el("topup-submit").disabled=true;
    try{
        var d=await request("/api/wallet/topups",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({amount:amount})});
        currentTopup=d.topup||d;
        el("topup-ref-display").textContent=currentTopup.requestReference||"Reference not returned";
        el("topup-followup").hidden=false;el("provider-reference").value="";
        var url=createCheckoutUrl(),pay=el("topup-checkout");
        if(url){pay.href=url;pay.hidden=false;el("topup-followup-copy").textContent="Open the configured SquashberryPay custom-amount checkout and pay exactly "+fmt(amount)+". Keep the provider transaction ID/receipt reference after payment.";}else{pay.hidden=true;el("topup-followup-copy").textContent="The SquashberryPay checkout link is not configured. If you already paid through the official channel, submit the provider transaction reference and wait for manual review.";}
        showMsg("topup-message","Top-up request created. "+(url?"Open the official checkout button below to pay.":"Checkout is not configured yet; no payment has been requested by this page."),url?"success":"info");
        el("topup-form").reset();await load();
    }catch(err){showMsg("topup-message",err.message||"Could not create a top-up request.","error");}
    finally{el("topup-submit").disabled=!verificationApproved||!api;}
});

// Submit Reference Form
el("submit-provider-ref-form").addEventListener("submit",async function(e){
    e.preventDefault();hideMsg("reference-message");
    if(!currentTopup||!currentTopup.id)return showMsg("reference-message","Create or select a top-up request first.","error");
    var ref=el("provider-reference").value.trim();
    if(ref.length<3)return showMsg("reference-message","Enter the SquashberryPay transaction reference shown after payment.","error");
    el("reference-submit").disabled=true;
    try{
        await request("/api/wallet/topups/"+encodeURIComponent(currentTopup.id)+"/submit-reference",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({providerReference:ref})});
        showMsg("reference-message","Reference submitted. Your balance remains unchanged while an administrator checks SquashberryPay.","success");
        currentTopup=null;el("topup-followup").hidden=true;await load();
    }catch(err){showMsg("reference-message",err.message||"Could not submit the payment reference.","error");}
    finally{el("reference-submit").disabled=!verificationApproved||!api;}
});

// Order Form - CRITICAL SUCCESS VIEW LOGIC
el("order-form").addEventListener("submit",async function(e){
    e.preventDefault();hideMsg("order-message");
    if(!verificationApproved)return showMsg("order-message","Account verification must be approved before using paid services.","error");
    if(!el("ownership-confirmed").checked)return showMsg("order-message","Confirm you own the device or have permission from its owner.","error");
    
    var isImei=el("service-type").value==="imei_check";
    
    if(isImei){
        var imei=el("device-identifier").value.replace(/\D/g,"");
        if(!validImeiInput(imei))return showMsg("order-message","Enter a valid 15-digit IMEI. Check the final digit and try again.","error");
        if(!activeImeiRequestId)activeImeiRequestId=newImeiRequestId();
        el("order-submit").disabled=true;
        try{
            var lookup=await request("/api/imei/check",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({imei:imei,requestId:activeImeiRequestId,ownershipConfirmed:true})});
            activeImeiRequestId=null;try{sessionStorage.removeItem("414unlock_pending_imei");}catch(_){}pendingImei="";
            renderImeiResult(lookup.result,Boolean(lookup.alreadyProcessed));
            showMsg("order-message",lookup.message||"IMEI lookup completed. "+(lookup.alreadyProcessed?"No new charge was made.":"D150 was charged."),"success");
            if(lookup.balance!==undefined)el("wallet-balance").textContent=fmt(lookup.balance);
            await load();
        }catch(err){
            showMsg("order-message",err.message||"The IMEI lookup could not be completed.","error");
            if(err.status&&err.code!=="LOOKUP_IN_PROGRESS"&&err.code!=="LOOKUP_RESERVATION_EXPIRED")activeImeiRequestId=null;
        }finally{el("order-submit").disabled=!verificationApproved||!api;}
        return;
    }

    if(!el("no-signal-confirmed").checked)return showMsg("order-message","Confirm that the listed service is Wi-Fi-only / no-signal.","error");
    
    var payload={
        serviceType:"unlock",modelKey:el("model-key").value,deviceModel:el("exact-model").value.trim(),
        identifierKind:detectIdentifierKind(el("device-identifier").value),
        identifier:normalizeDeviceIdentifier(el("device-identifier").value),
        issueDescription:el("issue-description").value.trim(),
        fastService:el("fast-service").checked,ownershipConfirmed:true,noSignalConfirmed:true
    };
    
    if(!payload.deviceModel||payload.identifier.length<6||payload.issueDescription.length<3)return showMsg("order-message","Enter the exact device model, a valid serial/IMEI and service notes.","error");
    
    el("order-submit").disabled=true;
    try{
        var d=await request("/api/orders",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
        
        // SUCCESS STATE TRANSITION
        if(d.order){
            // Populate success view
            el("success-order-id").textContent = d.order.id || "—";
            el("success-service").textContent = d.order.serviceName || "iPhone Unlock";
            el("success-model").textContent = d.order.deviceModel || d.order.modelName || modelNames[d.order.modelKey] || "iPhone";
            el("success-identifier").textContent = d.order.maskedIdentifier || "Protected";
            el("success-amount").textContent = fmt(d.order.amountDue);
            el("success-status").textContent = stateLabel(d.order.status || "pending");
            el("success-status").className = "badge badge-" + (d.order.status || "pending");
            el("success-server-message").textContent = d.message || "Your service request was accepted and queued for manual review.";
            el("success-created").textContent = dateText(d.order.createdAt);

            var hasReturnedBalance = d.balance !== undefined && d.balance !== null && Number.isFinite(Number(d.balance));
            el("success-balance-row").hidden = !hasReturnedBalance;
            if (hasReturnedBalance) {
                el("success-balance").textContent = fmt(d.balance);
                el("wallet-balance").textContent = fmt(d.balance);
            }
            
            // Hide form, show success
            el("request-form-container").hidden = true;
            el("request-success-view").hidden = false;
            
            // Reset form for next time
            el("order-form").reset();
            updateQuote();
            
            // Refresh wallet data in background
            await load();
        } else {
            // Fallback if API succeeds but order object is missing
            showMsg("order-message", (d.message || "Service request submitted successfully."), "success");
            el("order-form").reset();updateQuote();await load();
        }
    }catch(err){
        showMsg("order-message",err.message||"Could not submit the service request.","error");
    }finally{
        el("order-submit").disabled=!verificationApproved||!api;
    }
});

if(pendingImei){el("service-type").value="imei_check";el("device-identifier").value=pendingImei;}
updateQuote();
if(!token){location.replace(imeiSignInUrl());}else{disableForms(true);load();}

})();
