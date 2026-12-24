/* Iftar Saem 15 — standalone application */
const SUPABASE_URL="https://srfwrnqeywlpvraysedr.supabase.co";
const SUPABASE_ANON_KEY="sb_publishable_k93k2yPmVMBUxRuyWRTDig_9VVPsdMM";
if(!window.supabase?.createClient){console.error("Supabase SDK did not load");const form=document.getElementById("loginForm");if(form)form.addEventListener("submit",e=>e.preventDefault());const note=document.getElementById("loginMsg");if(note)note.textContent="تعذّر تحميل خدمة تسجيل الدخول. حدّث الصفحة أو جرّب بعد قليل.";throw new Error("Supabase SDK unavailable");}
const db=window.supabase.createClient(SUPABASE_URL,SUPABASE_ANON_KEY,{auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
const $=id=>document.getElementById(id);
let scanner=null, scanning=false, busy=false, currentPayload=null, currentPerson=null, people=[], scannerMode="delivery";
let authReady=false;
db.auth.onAuthStateChange((event,session)=>{if(event==="SIGNED_OUT"){show("appView",false);show("loginView");}if(event==="TOKEN_REFRESHED"&&session){console.info("Session refreshed");}});

function esc(v){return String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
function msg(id,text,type=""){const e=$(id);e.className="message "+type;e.textContent=text;}
function show(id,on=true){$(id).classList.toggle("hidden",!on);}
async function checkAdmin(){
 const {data:{session},error:sessionError}=await db.auth.getSession();
 authReady=true;
 if(sessionError){console.error("Session read failed",sessionError);show("loginView");show("appView",false);msg("loginMsg","تعذّر استرجاع جلسة الدخول: "+sessionError.message,"err");return;}
 if(!session){show("loginView");show("appView",false);return;}
 // Keep the authenticated session if the staff lookup fails; only deny access after a confirmed missing/inactive staff record.
 const {data:staff,error}=await db.from("iftar_staff").select("role,active").eq("user_id",session.user.id).maybeSingle();
 if(error){console.error("Staff lookup failed",error);show("loginView");show("appView",false);msg("loginMsg","الدخول صحيح، لكن تعذّر التثبت من صلاحيات الفريق: "+error.message,"err");return;}
 if(!staff){show("loginView");show("appView",false);msg("loginMsg","تم تسجيل الدخول، لكن الحساب غير مضاف في جدول iftar_staff. يلزم تفعيل الحساب من Supabase.","err");return;}
 if(!staff.active||!["admin","volunteer"].includes(staff.role)){show("loginView");show("appView",false);msg("loginMsg","الحساب موجود في فريق التوزيع لكنه غير مفعّل أو دوره غير صالح. راجع active و role في iftar_staff.","err");return;}
 show("loginView",false);show("appView");await loadPeople();
}
async function loadPeople(){
 const {data,error}=await db.from("iftar_people").select("*").order("created_at",{ascending:false});
 if(error){msg("tableMsg","تعذّر تحميل البيانات: "+error.message,"err");return;}
 people=data||[];render();
}
function render(){
 const allocated=people.reduce((s,p)=>s+Number(p.meals_allocated),0),delivered=people.reduce((s,p)=>s+Number(p.meals_delivered),0);
 $("sPeople").textContent=people.length;$("sAllocated").textContent=allocated;$("sDelivered").textContent=delivered;$("sRemaining").textContent=allocated-delivered;
 const q=$("searchInput").value.trim().toLowerCase();
 const list=people.filter(p=>[p.full_name,p.qr_payload,p.phone,p.zone].join(" ").toLowerCase().includes(q));
 $("peopleTable").innerHTML=list.map(p=>{const done=Number(p.meals_delivered)>=Number(p.meals_allocated);return '<tr><td><b>'+esc(p.full_name)+'</b></td><td><code>'+esc(p.qr_payload)+'</code></td><td>'+esc(p.phone||"—")+'</td><td>'+esc(p.zone||"—")+'</td><td>'+p.meals_allocated+'</td><td>'+p.meals_delivered+'</td><td><span class="pill '+(done?"done":"")+'">'+(done?"اكتمل التسليم":(p.meals_delivered?"تسليم جزئي":"في الانتظار"))+'</span></td></tr>';}).join("")||'<tr><td colspan="7">لا توجد نتائج.</td></tr>';
}
let scanFeedbackTimer=null, scanAudioContext=null;
function unlockScanAudio(){try{const AC=window.AudioContext||window.webkitAudioContext;if(!AC)return;if(!scanAudioContext)scanAudioContext=new AC();if(scanAudioContext.state==="suspended")scanAudioContext.resume();}catch(e){console.warn("Scan audio unavailable",e);}}
function playScanTone(){try{if(!scanAudioContext)return;const now=scanAudioContext.currentTime;[880,1175].forEach((freq,i)=>{const osc=scanAudioContext.createOscillator(),gain=scanAudioContext.createGain();osc.type="sine";osc.frequency.value=freq;gain.gain.setValueAtTime(0.0001,now+i*.13);gain.gain.exponentialRampToValueAtTime(.72,now+i*.13+.018);gain.gain.exponentialRampToValueAtTime(.0001,now+i*.13+.20);osc.connect(gain);gain.connect(scanAudioContext.destination);osc.start(now+i*.13);osc.stop(now+i*.13+.22);});}catch(e){console.warn("Scan tone failed",e);}}
function scanFeedback(success=false){
 const overlay=$("scanFeedback");if(!overlay)return;
 clearTimeout(scanFeedbackTimer);
 overlay.classList.toggle("success",success);overlay.classList.add("active");
 $("scanFeedbackIcon").textContent=success?"✓":"⌗";
 $("scanFeedbackTitle").textContent=success?"تمت قراءة الرمز بنجاح":"جاري قراءة QR";
 $("scanFeedbackSub").textContent=success?"تم التعرّف على البطاقة":"وجّه الكاميرا نحو الرمز";
 if(success)scanFeedbackTimer=setTimeout(()=>overlay.classList.remove("active","success"),1050);
}
function hideScanFeedback(){clearTimeout(scanFeedbackTimer);$("scanFeedback")?.classList.remove("active","success");}
function scanned(payload){
 currentPayload=payload;currentPerson=null;$("payloadText").textContent=payload;show("payloadBox");show("personPanel",false);show("registerPanel",false);
}
function setScannerMode(mode){
 scannerMode=mode;
 show("actionHome",false);show("scanWorkspace",true);
 $("workspaceTitle").textContent=mode==="add"?"تسجيل مستفيد جديد":"Scan للتوزيع";
 $("modeHint").textContent=mode==="add"?"أدخل بيانات المستفيد، وبعد الحفظ يتم إنشاء QR خاص به للطباعة.":"امسح QR الذي تم إنشاؤه للمستفيد عند تسجيله.";
 show("registerPanel",mode==="add");show("personPanel",false);show("payloadBox",false);currentPayload=null;currentPerson=null;
 show("scannerColumn",mode!=="add");show("generatedQrCard",false);
 if(mode==="add"){$("registerForm").classList.remove("hidden");$("registerForm").reset();stopCamera();msg("scanMsg","أدخل بيانات المستفيد ثم اضغط حفظ. سيتم توليد QR تلقائيًا.","ok");}
 else{msg("scanMsg","الكاميرا جاهزة لمسح QR المستفيد.");}
}
async function handleScan(decoded){
 if(busy)return;busy=true;
 try{
  if(scannerMode!=="delivery")return;
  const payload=String(decoded||"").trim();
  if(!payload){msg("scanMsg","الرمز غير صالح.","err");return;}
  scanFeedback(true);playScanTone();scanned(payload);msg("scanMsg","تمت قراءة الرمز، جاري البحث...");
  const {data,error}=await db.from("iftar_people").select("*").eq("qr_payload",payload).maybeSingle();
  if(error){msg("scanMsg","خطأ في البحث: "+error.message,"err");return;}
  if(data){
   if(scannerMode==="add"){msg("scanMsg","هذا QR مسجّل مسبقًا. لا يمكن إنشاء مستفيد مكرّر؛ انتقل إلى وضع التوزيع.","err");}
   else{displayPerson(data);msg("scanMsg","تم العثور على المنتفع.","ok");}
  }else{
   if(scannerMode==="add"){show("registerPanel");msg("scanMsg","QR جديد. أدخل بيانات المستفيد ثم احفظ لتسجيله مباشرة.","ok");}
   else{msg("scanMsg","هذا QR غير مسجّل. انتقل إلى وضع إضافة مستفيد لتسجيله أولًا.","err");}
  }
 }finally{setTimeout(()=>busy=false,1200);}
}
function displayPerson(p){
 currentPerson=p;show("registerPanel",false);show("personPanel");
 const remaining=Number(p.meals_allocated)-Number(p.meals_delivered);
 const last=p.last_delivery_at?new Date(p.last_delivery_at):null;
 const hoursSince=last?(Date.now()-last.getTime())/3600000:Infinity;
 const blocked=hoursSince<12;
 const status=$("deliveryStatus");
 if(status){
  status.className="record "+(blocked?"delivery-red":"delivery-green");
  status.innerHTML=blocked
   ? "<strong>تنبيه: تم تسليم وجبة لهذا المنتفع خلال آخر 12 ساعة.</strong><p>آخر تسليم: "+esc(last.toLocaleString("ar-TN"))+"</p><p>باقي تقريباً "+Math.ceil(12-hoursSince)+" ساعة قبل السماح بتسليم جديد.</p>"
   : "<strong>مسموح بالتسليم</strong><p>لم يتم تسجيل تسليم خلال آخر 12 ساعة.</p>";
 }
 $("personInfo").innerHTML='<p><strong>الاسم:</strong> '+esc(p.full_name)+'</p><p><strong>الهاتف:</strong> '+esc(p.phone||"—")+'</p><p><strong>المنطقة:</strong> '+esc(p.zone||"—")+'</p><p><strong>المخصص:</strong> '+p.meals_allocated+' وجبة</p><p><strong>المسلّم:</strong> '+p.meals_delivered+' وجبة</p><p><strong>المتبقي:</strong> '+remaining+' وجبة</p>';
 $("deliverAmount").max=remaining;$("deliverAmount").value=remaining?1:0;$("deliverAmount").disabled=remaining<=0||blocked;$("deliverBtn").disabled=remaining<=0||blocked;
 msg("deliverMsg",blocked?"التسليم موقوف مؤقتاً بسبب قاعدة 12 ساعة.":(remaining?"تأكد من العدد قبل تسجيل التسليم.":"تم تسليم كامل الوجبات لهذا المنتفع."),blocked?"err":"");
}
$("loginForm").addEventListener("submit",async e=>{
 e.preventDefault();if(busy)return;busy=true;$("loginBtn").disabled=true;msg("loginMsg","جاري تسجيل الدخول...");
 try{
  const {error}=await db.auth.signInWithPassword({email:$("email").value.trim(),password:$("password").value});
  if(error){msg("loginMsg","تعذّر الدخول: "+error.message,"err");return;}
  await checkAdmin();
 }catch(err){console.error("Login error",err);msg("loginMsg","صار خطأ أثناء الدخول: "+(err?.message||"تحقق من الاتصال ثم أعد المحاولة."),"err");}
 finally{$("loginBtn").disabled=false;busy=false;}
});
$("logoutBtn").onclick=async()=>{await stopCamera();await db.auth.signOut();show("appView",false);show("loginView");};
$("registerForm").addEventListener("submit",async e=>{
 e.preventDefault();
 $("savePersonBtn").disabled=true;msg("registerMsg","جاري حجز QR وتسجيل المستفيد...");
 const {data,error}=await db.rpc("register_iftar_person",{
  p_full_name:$("personName").value.trim(),
  p_phone:$("personPhone").value.trim()||null,
  p_meals_allocated:Number($("personMeals").value),
  p_zone:$("personZone").value.trim()||null
 });
 $("savePersonBtn").disabled=false;
 if(error){msg("registerMsg","فشل التسجيل: "+error.message,"err");return;}
 const person=Array.isArray(data)?data[0]:data;
 if(!person||!person.qr_payload){msg("registerMsg","لم يرجع كود QR من قاعدة البيانات. راجع إعداد SQL.","err");return;}
 currentPayload=person.qr_payload;
 await loadPeople();
 $("registerForm").classList.add("hidden");
 $("generatedQr").innerHTML="";
 if(!window.QRCode){msg("registerMsg","تم حفظ المستفيد، لكن مكتبة إنشاء QR لم تتحمّل.","err");return;}
 new QRCode($("generatedQr"),{text:currentPayload,width:240,height:240,colorDark:"#000000",colorLight:"#ffffff",correctLevel:QRCode.CorrectLevel.H});
 $("generatedQrName").textContent=person.full_name;
 $("generatedQrCode").textContent=currentPayload;
 $("generatedQrCardNo").textContent=currentPayload.split("-").slice(0,2).join("-");
 show("generatedQrCard");
 msg("registerMsg","تم تسجيل المستفيد وإسناد QR جاهز من البطاقات المطبوعة.","ok");
});
$("deliverBtn").onclick=async()=>{
 if(!currentPerson)return;
 const amount=Number($("deliverAmount").value);
 const remaining=Number(currentPerson.meals_allocated)-Number(currentPerson.meals_delivered);
 if(!Number.isInteger(amount)||amount<1||amount>remaining){msg("deliverMsg","أدخل عددًا صحيحًا لا يتجاوز الوجبات المتبقية.","err");return;}
 $("deliverBtn").disabled=true;
 const {data,error}=await db.rpc("record_iftar_delivery",{p_person_id:currentPerson.id,p_quantity:amount});
 $("deliverBtn").disabled=false;
 if(error){const blocked=/12 hours|12 ساعة/i.test(error.message);msg("deliverMsg",blocked?"ممنوع: تم تسجيل تسليم خلال آخر 12 ساعة.":"فشل تسجيل التسليم: "+error.message,"err");await loadPeople();const {data:fresh}=await db.from("iftar_people").select("*").eq("id",currentPerson.id).maybeSingle();if(fresh)displayPerson(fresh);return;}
 const person=Array.isArray(data)?data[0]:data;
 await loadPeople();if(person)displayPerson(person);
 msg("deliverMsg","تم تسجيل تسليم "+amount+" وجبة بنجاح.","ok");
};
async function startCamera(){
 if(scanning)return;unlockScanAudio();scanFeedback(false);
 if(!window.Html5Qrcode){msg("scanMsg","مكتبة قراءة QR لم تتحمّل. حدّث الصفحة أو تحقق من الإنترنت.","err");return;}
 try{scanner=new Html5Qrcode("reader");await scanner.start({facingMode:"environment"},{fps:10,qrbox:{width:245,height:245}},handleScan,()=>{});scanning=true;$("startBtn").disabled=true;$("stopBtn").disabled=false;msg("scanMsg","الكاميرا جاهزة. وجّهها نحو QR.");}
 catch(e){hideScanFeedback();msg("scanMsg","تعذّر تشغيل الكاميرا: "+(e.message||e)+". اسمح باستعمال الكاميرا.","err");}
}
$("startBtn").onclick=startCamera;
async function stopCamera(){hideScanFeedback();if(scanner&&scanning){await scanner.stop();await scanner.clear();}scanning=false;$("startBtn").disabled=false;$("stopBtn").disabled=true;}
$("stopBtn").onclick=stopCamera;$("printQrBtn").onclick=()=>{const qr=$("generatedQr").querySelector("canvas")||$("generatedQr").querySelector("img");if(!qr)return;const src=qr.tagName==="CANVAS"?qr.toDataURL("image/png"):qr.src;const w=window.open("","_blank");w.document.write('<html lang="ar"><head><title>QR المستفيد</title><style>body{font-family:Arial;text-align:center;padding:30px}img{width:300px;height:300px}h2{margin-bottom:8px}</style></head><body><h2>جمعية رواد الخير - إفطار صائم 15</h2><h3>'+esc($("generatedQrName").textContent)+'</h3><img src="'+src+'"><p><b>Carte: '+esc($("generatedQrCardNo").textContent)+'</b></p><p><b>Code: '+esc($("generatedQrCode").textContent)+'</b></p><p>جمعية رواد الخير</p></body></html>');w.document.close();w.onload=()=>w.print();};$("hidePersonBtn").onclick=()=>show("personPanel",false);$("refreshBtn").onclick=loadPeople;$("searchInput").addEventListener("input",render);
window.addEventListener("online",()=>{if(authReady)loadPeople();});
document.addEventListener("visibilitychange",()=>{if(!document.hidden&&authReady&&document.getElementById("appView")&&!document.getElementById("appView").classList.contains("hidden"))loadPeople();});$("openRegister").onclick=()=>{setScannerMode("add");};$("openDistribution").onclick=()=>{setScannerMode("delivery");startCamera();};$("backHomeBtn").onclick=async()=>{await stopCamera();show("scanWorkspace",false);show("actionHome",true);show("registerPanel",false);show("personPanel",false);currentPayload=null;currentPerson=null;};
checkAdmin();
