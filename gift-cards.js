(function(){
"use strict";
var cfg=window.UNLOCK414_CONFIG||{},api=String(cfg.API_BASE_URL||"").replace(/\/+$/,""),session=window.UNLOCK414_SESSION||null;
var token=session&&session.getToken?session.getToken():(localStorage.getItem("414unlock_token")||sessionStorage.getItem("414unlock_token"));
var form=document.getElementById("gift-card-form"),input=document.getElementById("gift-card-code"),button=document.getElementById("gift-card-submit"),message=document.getElementById("gift-card-message");
function show(text,type){message.textContent=text;message.className="msg show "+(type||"");}
if(!token){location.replace("account.html?flow=signin&return=gift-card");return;}
if(!api){show("The secure 414Unlock service is unavailable. Please try again later.","error");button.disabled=true;return;}
form.addEventListener("submit",async function(event){
 event.preventDefault();var code=input.value.trim().toUpperCase();if(!code){show("Enter your gift-card code.","error");return;}
 button.disabled=true;button.textContent="Verifying code…";message.className="msg";
 try{var response=await fetch(api+"/api/wallet/gift-cards/redeem",{method:"POST",headers:{"Authorization":"Bearer "+token,"Content-Type":"application/json","Accept":"application/json"},body:JSON.stringify({code:code})});var data={};try{data=await response.json();}catch(_){}
 if(!response.ok||data.ok!==true)throw new Error(data.message||data.error||"We couldn't redeem this gift card. Check the code and try again.");
 show((data.message||"Gift card redeemed.")+" New wallet balance: GMD "+Number(data.balance||0).toLocaleString("en-GM")+".","success");input.value="";button.disabled=false;button.textContent="Redeem another Gift Card";
 }catch(error){show(error.message||"We couldn't redeem this gift card. Please try again.","error");button.textContent="Redeem Gift Card";button.disabled=false;}
});
input.addEventListener("input",function(){var start=input.selectionStart;input.value=input.value.toUpperCase().replace(/[^A-Z0-9-]/g,"");try{input.setSelectionRange(start,start);}catch(_){}});
})();