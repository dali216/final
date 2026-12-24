package tn.rouedalkhair.iftar;

import android.app.Activity;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.content.*;
import android.net.Uri;
import android.app.DownloadManager;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import android.graphics.*;
import android.graphics.drawable.GradientDrawable;
import android.print.*;
import android.view.*;
import android.widget.*;
import android.text.*;
import android.util.TypedValue;
import com.journeyapps.barcodescanner.CaptureActivity;
import com.google.zxing.integration.android.IntentIntegrator;
import com.google.zxing.integration.android.IntentResult;
import com.google.zxing.*;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.qrcode.QRCodeWriter;
import okhttp3.*;
import org.json.*;
import java.io.IOException;
import java.util.*;
import java.util.concurrent.*;
import java.net.URLEncoder;

public class MainActivity extends Activity {
 private static final String BASE="https://srfwrnqeywlpvraysedr.supabase.co";
 private static final String API_KEY="sb_publishable_k93k2yPmVMBUxRuyWRTDig_9VVPsdMM";
 private static final String PREF="iftar_native_session";
 private final OkHttpClient client=new OkHttpClient();
 private final ExecutorService io=Executors.newSingleThreadExecutor();
 private SharedPreferences prefs; private String token="",refreshToken="",uid="";
 private LinearLayout root,content; private EditText searchBox; private TextView statusView;
 private final int navy=Color.rgb(20,55,48),blue=Color.rgb(32,111,88),ink=Color.rgb(27,52,45),muted=Color.rgb(91,113,105);
 private JSONObject currentPerson; private JSONArray people=new JSONArray(); private String pendingQr=""; private String staffRole=""; private EditText beneficiaryLatField,beneficiaryLngField; private org.osmdroid.views.MapView beneficiaryMap; private static final int CAMERA_PERMISSION_REQUEST=506, BENEFICIARY_LOCATION_PERMISSION_REQUEST=507;
 private long updateDownloadId=-1; private BroadcastReceiver updateReceiver;

 @Override public void onCreate(Bundle b){super.onCreate(b);getWindow().setStatusBarColor(navy);getWindow().setNavigationBarColor(navy);prefs=getSharedPreferences(PREF,MODE_PRIVATE);token=prefs.getString("token","");refreshToken=prefs.getString("refresh","");uid=prefs.getString("uid","");if(!token.isEmpty())verifyStaff();else loginScreen();}
 private int dp(float v){return (int)(v*getResources().getDisplayMetrics().density+.5f);}
 private GradientDrawable shape(int c,int r){GradientDrawable d=new GradientDrawable();d.setColor(c);d.setCornerRadius(dp(r));return d;}
 private TextView txt(String s,int size,int color,boolean bold){TextView t=new TextView(this);t.setText(s);t.setTextSize(size);t.setTextColor(color);t.setGravity(Gravity.RIGHT);if(bold)t.setTypeface(Typeface.DEFAULT,Typeface.BOLD);t.setPadding(0,dp(3),0,dp(3));return t;}
 private LinearLayout col(){LinearLayout l=new LinearLayout(this);l.setOrientation(1);l.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);return l;}
 private LinearLayout row(){LinearLayout l=new LinearLayout(this);l.setOrientation(0);l.setGravity(Gravity.CENTER_VERTICAL);l.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);return l;}
 private void base(){ScrollView sc=new ScrollView(this);root=col();root.setPadding(dp(16),dp(16),dp(16),dp(28));root.setBackgroundColor(Color.rgb(245,247,242));sc.setFillViewport(true);sc.addView(root);setContentView(sc);}
 private void add(LinearLayout p,View v,int w,int h,int top){LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(w<0?w:dp(w),h<0?h:dp(h));lp.topMargin=dp(top);p.addView(v,lp);}
 private Button btn(String s){Button b=new Button(this);b.setText(s);b.setTextColor(Color.WHITE);b.setTextSize(14);b.setAllCaps(false);b.setTypeface(null,Typeface.BOLD);b.setBackground(shape(blue,16));return b;}
 private EditText input(String hint,int type){EditText e=new EditText(this);e.setSingleLine(true);e.setTextSize(15);e.setHint(hint);e.setInputType(type);e.setPadding(dp(14),dp(9),dp(14),dp(9));e.setTextColor(ink);e.setHintTextColor(muted);e.setBackground(shape(Color.rgb(247,249,246),14));return e;}
 private void header(String subtitle){LinearLayout h=col();h.setPadding(dp(20),dp(20),dp(20),dp(20));h.setBackground(shape(navy,24));root.addView(h);TextView title=txt("إفطار صائم 15",25,Color.WHITE,true);h.addView(title);h.addView(txt("جمعية رواد الخير · "+subtitle,12,Color.rgb(224,237,228),false));}
 private void message(String s){Toast.makeText(this,s,Toast.LENGTH_LONG).show();}
 private void loginScreen(){
  base();LinearLayout c=col();c.setPadding(dp(24),dp(26),dp(24),dp(26));c.setBackground(shape(Color.WHITE,28));add(root,c,-1,-2,70);
  ImageView logo=new ImageView(this);logo.setImageResource(R.drawable.association_mark);add(c,logo,68,68,0);
  add(c,txt("إفطار صائم 15",26,ink,true),-1,-2,22);c.addView(txt("فضاء فريق التوزيع · رواد الخير",13,muted,false));add(c,txt("تسجيل الدخول",20,ink,true),-1,-2,28);
  EditText email=input("البريد الإلكتروني",33),pass=input("كلمة المرور",129);add(c,email,-1,52,8);add(c,pass,-1,52,12);
  Button go=btn("دخول إلى النظام");add(c,go,-1,54,20);TextView status=txt("",13,Color.RED,false);add(c,status,-1,-2,10);
  Button signup=btn("إنشاء حساب متطوّع");add(c,signup,-1,48,10);signup.setOnClickListener(v->signupDialog());
  go.setOnClickListener(v->{String em=email.getText().toString().trim(),pw=pass.getText().toString();if(em.isEmpty()||pw.isEmpty()){status.setText("أدخل البريد وكلمة المرور.");return;}go.setEnabled(false);status.setTextColor(blue);status.setText("جاري التحقق…");io.execute(()->{try{JSONObject body=new JSONObject().put("email",em).put("password",pw);JSONObject res=post("/auth/v1/token?grant_type=password",body,false);saveSession(res);runOnUiThread(this::verifyStaff);}catch(Exception ex){runOnUiThread(()->{status.setText(errorText(ex));go.setEnabled(true);});}});});
 }
 private void signupDialog(){
  LinearLayout form=col();form.setPadding(dp(20),dp(12),dp(20),dp(12));
  EditText email=input("البريد الإلكتروني",33),pass=input("كلمة المرور (8 أحرف على الأقل)",129);
  add(form,email,-1,52,8);add(form,pass,-1,52,10);
  android.app.AlertDialog dialog=new android.app.AlertDialog.Builder(this).setTitle("إنشاء حساب متطوّع").setMessage("يلزم موافقة الإدارة قبل الدخول للنظام.").setView(form).setNegativeButton("إلغاء",null).setPositiveButton("إنشاء",null).create();
  dialog.setOnShowListener(d->dialog.getButton(-1).setOnClickListener(v->{
   String em=email.getText().toString().trim(),pw=pass.getText().toString();
   if(!android.util.Patterns.EMAIL_ADDRESS.matcher(em).matches()||pw.length()<8){message("تثبّت من البريد وكلمة المرور.");return;}
   dialog.getButton(-1).setEnabled(false);
   io.execute(()->{try{post("/auth/v1/signup",new JSONObject().put("email",em).put("password",pw),false);runOnUiThread(()->{dialog.dismiss();message("تم طلب إنشاء الحساب. أكّد بريدك إن لزم، ثم اطلب تفعيلك من الإدارة.");});}catch(Exception e){runOnUiThread(()->{dialog.getButton(-1).setEnabled(true);message(errorText(e));});}});
  }));dialog.show();
 }
 private void saveSession(JSONObject o)throws Exception{token=o.getString("access_token");refreshToken=o.optString("refresh_token","");uid=o.getJSONObject("user").getString("id");prefs.edit().putString("token",token).putString("refresh",refreshToken).putString("uid",uid).apply();}
 private JSONObject request(String path,JSONObject body,String method,boolean auth)throws Exception{
  Request.Builder b=new Request.Builder().url(BASE+path).addHeader("apikey",API_KEY).addHeader("Accept","application/json");
  if(path.startsWith("/rest/v1/iftar_donations")&&method.equals("POST"))b.addHeader("Prefer","return=representation");
  if(auth&&!token.isEmpty())b.addHeader("Authorization","Bearer "+token);
  if(body!=null)b.addHeader("Content-Type","application/json").method(method,RequestBody.create(body.toString(),MediaType.parse("application/json")));
  else b.method(method,method.equals("GET")?null:RequestBody.create(new byte[0],null));
  try(Response r=client.newCall(b.build()).execute()){String raw=r.body()!=null?r.body().string():"";if(r.code()==401&&auth&&refreshToken.length()>0){refreshSession();return request(path,body,method,true);}if(!r.isSuccessful())throw new Exception(parseError(raw));if(raw.isEmpty())return new JSONObject();return raw.startsWith("[")?new JSONObject().put("_array",new JSONArray(raw)):new JSONObject(raw);}
 }
 private JSONObject post(String path,JSONObject body,boolean auth)throws Exception{return request(path,body,"POST",auth);}
 private void refreshSession()throws Exception{JSONObject o=post("/auth/v1/token?grant_type=refresh_token",new JSONObject().put("refresh_token",refreshToken),false);saveSession(o);}
 private String parseError(String raw){try{JSONObject o=new JSONObject(raw);return o.optString("message",o.optString("msg",o.optString("details",raw)));}catch(Exception e){return raw;}}
 private String errorText(Exception e){return e.getMessage()==null?"حدث خطأ غير متوقع":e.getMessage();}
 private void verifyStaff(){io.execute(()->{try{JSONObject res=request("/rest/v1/iftar_staff?select=role,active&user_id=eq."+uid+"&limit=1",null,"GET",true);JSONArray a=res.optJSONArray("_array");if(a==null||a.length()==0||!a.getJSONObject(0).optBoolean("active"))throw new Exception("هذا الحساب غير مفعّل ضمن فريق التوزيع.");String role=a.getJSONObject(0).optString("role");if(!role.equals("admin")&&!role.equals("volunteer"))throw new Exception("صلاحيات الحساب غير كافية.");staffRole=role;runOnUiThread(()->{dashboard();checkForUpdate(false);});}catch(Exception e){runOnUiThread(()->{prefs.edit().clear().apply();token="";refreshToken="";uid="";loginScreen();message(errorText(e));});}});}
 private void dashboard(){
  if(Build.VERSION.SDK_INT>=33 && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)!=android.content.pm.PackageManager.PERMISSION_GRANTED && !prefs.getBoolean("asked_notifications",false)){prefs.edit().putBoolean("asked_notifications",true).apply();requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS},508);}
  base();header("لوحة القيادة");LinearLayout top=row();Button out=btn("خروج");add(root,out,-2,46,12);out.setOnClickListener(v->{prefs.edit().clear().apply();token="";refreshToken="";uid="";loginScreen();});
  add(root,txt("نظرة عامة",22,ink,true),-1,-2,24);
  LinearLayout stats=row();add(root,stats,-1,-2,12);String[] names={"المنتفعون","المخصص","المسلّم","المتبقي"};TextView[] values=new TextView[4];
  for(int i=0;i<4;i++){LinearLayout box=col();box.setPadding(dp(8),dp(14),dp(8),dp(14));box.setGravity(Gravity.CENTER);box.setBackground(shape(Color.WHITE,18));LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(0,-2,1);lp.setMargins(dp(3),0,dp(3),0);stats.addView(box,lp);values[i]=txt("—",23,blue,true);values[i].setGravity(Gravity.CENTER);box.addView(values[i]);TextView lab=txt(names[i],10,muted,true);lab.setGravity(Gravity.CENTER);box.addView(lab);}
  Button update=btn("التحقق من وجود تحديث");add(root,update,-1,50,12);update.setOnClickListener(v->checkForUpdate(true));
  add(root,txt("الخدمات",19,ink,true),-1,-2,24);
  action(root,"▦","مسح QR للتوزيع","قراءة البطاقة وتأكيد تسليم الوجبات",()->scan());
  action(root,"⌕","بحث برقم البطاقة","إدخال رمز QR يدويًا عند تعذّر المسح",()->manualCode());
  action(root,"＋","تسجيل منتفع جديد","حجز QR جاهز وتسجيل بيانات المستفيد",()->registerScreen());
  action(root,"☷","قائمة المنتفعين","بحث ومتابعة جميع الحالات",()->peopleScreen());
  action(root,"⌖","ابدأ مشاركة موقعي","تحديث GPS في الخلفية أثناء مهمة التوزيع",()->requestLocationPermissionAndStart());
  action(root,"■","أوقف مشاركة موقعي","إيقاف التتبع وإزالة الإشعار الدائم",()->stopLocationSharing());
  action(root,"＋","وصل تبرّع","تسجيل تبرّع وطباعة وصل رسمي",()->donationScreen());
  if("admin".equals(staffRole))action(root,"▤","سجلّ التبرعات","عرض جميع التبرعات المسجّلة",()->donationLedgerScreen());
  if("admin".equals(staffRole))action(root,"▣","لوحة الإدارة","إحصائيات مفصلة وخريطة مواقع المنتفعين",()->adminDashboardScreen());
  io.execute(()->{try{JSONObject res=request("/rest/v1/iftar_people?select=meals_allocated,meals_delivered",null,"GET",true);JSONArray a=res.optJSONArray("_array");int al=0,de=0,n=a==null?0:a.length();for(int i=0;i<n;i++){al+=a.getJSONObject(i).optInt("meals_allocated");de+=a.getJSONObject(i).optInt("meals_delivered");}final String[] v={""+n,""+al,""+de,""+(al-de)};runOnUiThread(()->{for(int i=0;i<4;i++)values[i].setText(v[i]);});}catch(Exception e){runOnUiThread(()->message("تعذّر تحميل الإحصائيات: "+errorText(e)));}});
 }

 private static final int LOCATION_PERMISSION_REQUEST = 505;
 private void requestLocationPermissionAndStart() {
  if (Build.VERSION.SDK_INT >= 23 && checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
   requestPermissions(new String[]{android.Manifest.permission.ACCESS_FINE_LOCATION, android.Manifest.permission.ACCESS_COARSE_LOCATION}, LOCATION_PERMISSION_REQUEST);
   return;
  }
  startLocationSharing();
 }
 @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
  super.onRequestPermissionsResult(requestCode, permissions, grantResults);
  if (requestCode == LOCATION_PERMISSION_REQUEST) {
   boolean granted = false;
   for (int result : grantResults) if (result == android.content.pm.PackageManager.PERMISSION_GRANTED) granted = true;
   if (granted) startLocationSharing(); else message("يلزم السماح بالموقع باش تظهر إحداثياتك على خريطة الإدارة.");
  } else if(requestCode==CAMERA_PERMISSION_REQUEST){boolean granted=grantResults.length>0&&grantResults[0]==android.content.pm.PackageManager.PERMISSION_GRANTED;if(granted)startQrScanner();else message("يلزم السماح بالكاميرا لمسح QR.");} else if(requestCode==BENEFICIARY_LOCATION_PERMISSION_REQUEST){boolean granted=grantResults.length>0&&grantResults[0]==android.content.pm.PackageManager.PERMISSION_GRANTED;if(granted)captureBeneficiaryLocation();else message("ما تمّش السماح بالموقع. تنجم تدخل الإحداثيات يدويًا.");}
 }
 private void startLocationSharing() {
  try {
   Intent service = new Intent(this, VolunteerLocationService.class);
   service.setAction(VolunteerLocationService.ACTION_START);
   service.putExtra(VolunteerLocationService.EXTRA_TOKEN, token);
   service.putExtra(VolunteerLocationService.EXTRA_MEMBER_ID, uid);
   service.putExtra(VolunteerLocationService.EXTRA_API_KEY, API_KEY);
   if (Build.VERSION.SDK_INT >= 26) startForegroundService(service); else startService(service);
   message("بدأت مشاركة الموقع. تنجم توقفها من لوحة القيادة.");
  } catch (Exception e) { message("تعذّر تشغيل مشاركة الموقع: " + errorText(e)); }
 }
 private void stopLocationSharing() {
  Intent service = new Intent(this, VolunteerLocationService.class);
  service.setAction(VolunteerLocationService.ACTION_STOP);
  startService(service);
  message("تم طلب إيقاف مشاركة الموقع.");
 }

 private void action(LinearLayout parent,String icon,String title,String desc,Runnable run){LinearLayout item=row();item.setPadding(dp(14),dp(14),dp(14),dp(14));item.setBackground(shape(Color.WHITE,18));add(parent,item,-1,-2,10);TextView ic=txt(icon,24,blue,true);ic.setGravity(Gravity.CENTER);ic.setBackground(shape(Color.rgb(230,242,234),15));item.addView(ic,new LinearLayout.LayoutParams(dp(50),dp(50)));LinearLayout labels=col();LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(0,-2,1);lp.setMargins(dp(12),0,0,0);item.addView(labels,lp);labels.addView(txt(title,15,ink,true));labels.addView(txt(desc,11,muted,false));item.setElevation(dp(1));item.setOnClickListener(v->run.run());}
 private void scan(){if(Build.VERSION.SDK_INT>=23&&checkSelfPermission(android.Manifest.permission.CAMERA)!=android.content.pm.PackageManager.PERMISSION_GRANTED){requestPermissions(new String[]{android.Manifest.permission.CAMERA},CAMERA_PERMISSION_REQUEST);return;}startQrScanner();}
 private void startQrScanner(){try{IntentIntegrator in=new IntentIntegrator(this);in.setDesiredBarcodeFormats(IntentIntegrator.QR_CODE);in.setPrompt("قرّب الكاميرا من رمز QR وخليه داخل الإطار");in.setBeepEnabled(true);in.setOrientationLocked(false);in.setCaptureActivity(CaptureActivity.class);in.initiateScan();}catch(Exception e){message("تعذّر فتح قارئ QR: "+errorText(e));}}
 @Override protected void onActivityResult(int req,int result,Intent data){IntentResult scan=IntentIntegrator.parseActivityResult(req,result,data);if(scan!=null){if(scan.getContents()!=null)findPerson(scan.getContents().trim());else message("تم إلغاء المسح.");return;}super.onActivityResult(req,result,data);}
 private void manualCode(){
  EditText code=input("رقم البطاقة أو رمز QR",1);
  new android.app.AlertDialog.Builder(this).setTitle("بحث برقم البطاقة").setView(code)
   .setNegativeButton("إلغاء",null).setPositiveButton("بحث",(d,w)->{
    String q=code.getText().toString().trim();if(q.isEmpty())message("أدخل رقم البطاقة.");else findPerson(q);
   }).show();
 }
 private void findPerson(String payload){io.execute(()->{try{String q=URLEncoder.encode(payload,"UTF-8");JSONObject r=request("/rest/v1/iftar_people?select=*&qr_payload=eq."+q+"&limit=1",null,"GET",true);JSONArray a=r.optJSONArray("_array");if(a==null||a.length()==0)throw new Exception("رمز QR غير مسجّل.");currentPerson=a.getJSONObject(0);runOnUiThread(this::personScreen);}catch(Exception e){runOnUiThread(()->message(errorText(e)));}});}
 
 private void checkForUpdate(boolean showCurrent){
  io.execute(()->{try{
   Request req=new Request.Builder().url("https://api.github.com/repos/dali216/iftar/releases/latest").header("Accept","application/vnd.github+json").build();
   try(Response response=client.newCall(req).execute()){
    if(!response.isSuccessful())throw new Exception("تعذّر التحقق من التحديثات.");
    JSONObject release=new JSONObject(response.body().string());String tag=release.optString("tag_name","");JSONArray assets=release.optJSONArray("assets");String apk="";
    if(assets!=null)for(int i=0;i<assets.length();i++){JSONObject a=assets.getJSONObject(i);if(a.optString("name").endsWith(".apk")){apk=a.optString("browser_download_url");break;}}
    if(apk.isEmpty())throw new Exception("لا توجد نسخة APK منشورة بعد.");
    int latest=0;try{java.util.regex.Matcher versionMatcher=java.util.regex.Pattern.compile("versionCode\\s*=\\s*(\\d+)").matcher(release.optString("body",""));if(versionMatcher.find())latest=Integer.parseInt(versionMatcher.group(1));}catch(Exception ignored){}
    int installed=getPackageManager().getPackageInfo(getPackageName(),0).versionCode;
    if(latest>installed){String url=apk;runOnUiThread(()->new android.app.AlertDialog.Builder(this).setTitle("تحديث جديد متوفر").setMessage("الإصدار "+tag+" جاهز. تحب تحدّث التطبيق توا؟").setNegativeButton("لاحقًا",null).setPositiveButton("تحديث", (d,w)->downloadUpdate(url)).show());}
    else if(showCurrent)runOnUiThread(()->message("التطبيق محدّث، ما فماش نسخة أحدث."));
   }
  }catch(Exception e){if(showCurrent)runOnUiThread(()->message("تعذّر التحقق: "+errorText(e)));}});
 }
 private void downloadUpdate(String url){
  try{
   DownloadManager dm=(DownloadManager)getSystemService(DOWNLOAD_SERVICE);
   DownloadManager.Request req=new DownloadManager.Request(Uri.parse(url)).setTitle("تحديث إفطار صائم 15").setDescription("جاري تحميل التحديث").setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED).setDestinationInExternalPublicDir(android.os.Environment.DIRECTORY_DOWNLOADS,"iftar-saem-update.apk");
   updateDownloadId=dm.enqueue(req);
   if(updateReceiver!=null)try{unregisterReceiver(updateReceiver);}catch(Exception ignored){}
   updateReceiver=new BroadcastReceiver(){@Override public void onReceive(Context context,Intent intent){long id=intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID,-1);if(id!=updateDownloadId)return;try{unregisterReceiver(this);}catch(Exception ignored){}Uri uri=dm.getUriForDownloadedFile(id);if(uri==null){message("فشل تحميل التحديث.");return;}installUpdate(uri);}};
   IntentFilter filter=new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
   if(Build.VERSION.SDK_INT>=33)registerReceiver(updateReceiver,filter,Context.RECEIVER_NOT_EXPORTED);else registerReceiver(updateReceiver,filter);
   message("بدأ تحميل التحديث. سيظهر إشعار عند اكتماله.");
  }catch(Exception e){message("تعذّر تحميل التحديث: "+errorText(e));}
 }
 private void installUpdate(Uri uri){
  try{
   if(Build.VERSION.SDK_INT>=26&&!getPackageManager().canRequestPackageInstalls()){
    Intent settings=new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,Uri.parse("package:"+getPackageName()));startActivity(settings);message("اسمح للتطبيق بتثبيت التحديث، ثم افتح ملف التحديث من التنزيلات.");return;
   }
   Intent install=new Intent(Intent.ACTION_VIEW);install.setDataAndType(uri,"application/vnd.android.package-archive");install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION|Intent.FLAG_ACTIVITY_NEW_TASK);startActivity(install);
  }catch(Exception e){message("افتح ملف iftar-saem-update.apk من مجلد Downloads لإكمال التحديث.");}
 }


 private void captureBeneficiaryLocation(){
  try{android.location.LocationManager lm=(android.location.LocationManager)getSystemService(LOCATION_SERVICE);android.location.Location best=null;for(String provider:new String[]{android.location.LocationManager.GPS_PROVIDER,android.location.LocationManager.NETWORK_PROVIDER}){try{android.location.Location x=lm.getLastKnownLocation(provider);if(x!=null&&(best==null||x.getTime()>best.getTime()))best=x;}catch(Exception ignored){}}
   if(best!=null){setBeneficiaryCoords(best);return;}message("نستناو في تحديد الموقع…");android.location.Criteria c=new android.location.Criteria();c.setAccuracy(android.location.Criteria.ACCURACY_FINE);
   lm.requestSingleUpdate(c,new android.location.LocationListener(){public void onLocationChanged(android.location.Location l){setBeneficiaryCoords(l);}public void onStatusChanged(String p,int st,Bundle b){}public void onProviderEnabled(String p){}public void onProviderDisabled(String p){runOnUiThread(()->message("فعّل GPS في التليفون."));}},null);
  }catch(SecurityException e){message("يلزم السماح بالموقع.");}catch(Exception e){message("تعذّر تحديد الموقع: "+errorText(e));}
 }
 private void setBeneficiaryCoords(android.location.Location l){runOnUiThread(()->{if(beneficiaryLatField!=null&&beneficiaryLngField!=null){beneficiaryLatField.setText(String.valueOf(l.getLatitude()));beneficiaryLngField.setText(String.valueOf(l.getLongitude()));message("تم تحديد الإحداثيات. تأكّد اللي إنت واقف في عنوان المنتفع.");}});}
 private void openMap(double lat,double lng,String label){try{startActivity(new Intent(Intent.ACTION_VIEW,Uri.parse("geo:"+lat+","+lng+"?q="+lat+","+lng+"("+Uri.encode(label)+")")));}catch(Exception e){message("ما فماش تطبيق خرائط مثبت.");}}
 private void adminDashboardScreen(){base();header("لوحة الإدارة");add(root,txt("إحصائيات التوزيع",21,ink,true),-1,-2,20);TextView totals=txt("جاري تحميل الإحصائيات…",14,blue,true);add(root,totals,-1,-2,10);
  LinearLayout chart=col();chart.setPadding(dp(12),dp(12),dp(12),dp(12));chart.setBackground(shape(Color.WHITE,16));add(root,chart,-1,-2,12);
  Button map=btn("خريطة مواقع المنتفعين");add(root,map,-1,52,12);map.setOnClickListener(v->beneficiaryMapScreen());Button list=btn("قائمة المنتفعين");add(root,list,-1,52,10);list.setOnClickListener(v->peopleScreen());Button refresh=btn("تحديث الإحصائيات");add(root,refresh,-1,48,10);refresh.setOnClickListener(v->adminDashboardScreen());Button back=btn("العودة للوحة الرئيسية");add(root,back,-1,48,10);back.setOnClickListener(v->dashboard());
  io.execute(()->{try{JSONObject res=request("/rest/v1/iftar_people?select=meals_allocated,meals_delivered,lat,lng",null,"GET",true);JSONArray a=res.optJSONArray("_array");int allocated=0,delivered=0,located=0,n=a==null?0:a.length();for(int i=0;i<n;i++){JSONObject p=a.getJSONObject(i);allocated+=p.optInt("meals_allocated");delivered+=p.optInt("meals_delivered");if(!p.isNull("lat")&&!p.isNull("lng"))located++;}String report="عدد المنتفعين: "+n+"\nالوجبات المخصصة: "+allocated+"\nالوجبات المسلّمة: "+delivered+"\nالمتبقية: "+(allocated-delivered)+"\nمنتفعون عندهم موقع GPS: "+located;final int al=allocated,de=delivered;runOnUiThread(()->{totals.setText(report);chart.removeAllViews();chart.addView(txt("نسبة التسليم",16,ink,true));for(String label:new String[]{"المخصص","المسلّم","المتبقي"}){int val=label.equals("المخصص")?al:label.equals("المسلّم")?de:Math.max(0,al-de);chart.addView(txt(label+" · "+val,13,ink,false));LinearLayout track=row();track.setBackground(shape(Color.rgb(230,238,233),8));add(chart,track,-1,14,3);View bar=new View(this);bar.setBackground(shape(blue,8));track.addView(bar,new LinearLayout.LayoutParams(0,-1,Math.max(0.001f,Math.min(1f,val/(float)Math.max(1,al)))));track.addView(new View(this),new LinearLayout.LayoutParams(0,-1,Math.max(0.001f,1-val/(float)Math.max(1,al))));}});}catch(Exception e){runOnUiThread(()->totals.setText("تعذّر تحميل لوحة الإدارة: "+errorText(e)));}});
 }
 private void beneficiaryMapScreen(){base();header("خريطة المنتفعين");add(root,txt("الخريطة تعرض المنتفعين المسجّلين بإحداثيات GPS. اضغط على العلامة لعرض الاسم.",13,muted,false),-1,-2,10);org.osmdroid.config.Configuration.getInstance().setUserAgentValue(getPackageName());beneficiaryMap=new org.osmdroid.views.MapView(this);beneficiaryMap.setTileSource(org.osmdroid.tileprovider.tilesource.TileSourceFactory.MAPNIK);beneficiaryMap.setMultiTouchControls(true);beneficiaryMap.getController().setZoom(8.5);beneficiaryMap.getController().setCenter(new org.osmdroid.util.GeoPoint(36.8,10.18));add(root,beneficiaryMap,-1,340,10);TextView count=txt("جاري تحميل المواقع…",13,blue,true);add(root,count,-1,-2,8);
  io.execute(()->{try{JSONObject res=request("/rest/v1/iftar_people?select=id,full_name,phone,zone,lat,lng&order=created_at.desc&limit=2000",null,"GET",true);JSONArray a=res.optJSONArray("_array");runOnUiThread(()->{int located=0;org.osmdroid.util.GeoPoint first=null;if(a!=null)for(int i=0;i<a.length();i++){JSONObject p=a.optJSONObject(i);if(p==null||p.isNull("lat")||p.isNull("lng"))continue;double lat=p.optDouble("lat"),lng=p.optDouble("lng");org.osmdroid.views.overlay.Marker marker=new org.osmdroid.views.overlay.Marker(beneficiaryMap);marker.setPosition(new org.osmdroid.util.GeoPoint(lat,lng));marker.setAnchor(org.osmdroid.views.overlay.Marker.ANCHOR_CENTER,org.osmdroid.views.overlay.Marker.ANCHOR_BOTTOM);marker.setTitle(p.optString("full_name"));marker.setSnippet(p.optString("zone","")+" · "+p.optString("phone",""));marker.setOnMarkerClickListener((m,mv)->{m.showInfoWindow();return true;});beneficiaryMap.getOverlays().add(marker);if(first==null)first=new org.osmdroid.util.GeoPoint(lat,lng);located++;}if(first!=null){beneficiaryMap.getController().setZoom(12.0);beneficiaryMap.getController().setCenter(first);}beneficiaryMap.invalidate();count.setText("عدد المنتفعين الظاهرين على الخريطة: "+located);if(located==0)message("ما فماش منتفعين عندهم إحداثيات. حدّد الموقع وقت التسجيل.");});}catch(Exception e){runOnUiThread(()->count.setText("تعذّر تحميل المواقع: "+errorText(e)));}});
  Button back=btn("رجوع للوحة الإدارة");add(root,back,-1,48,12);back.setOnClickListener(v->adminDashboardScreen());
 }
 private void personScreen(){
  JSONObject p=currentPerson;base();header("بطاقة المنتفع");add(root,txt(p.optString("full_name"),23,ink,true),-1,-2,20);
  int allocated=p.optInt("meals_allocated"),delivered=p.optInt("meals_delivered"),remaining=allocated-delivered;long last=0;try{String stamp=p.optString("last_delivery_at");java.text.SimpleDateFormat fmt=new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",java.util.Locale.US);fmt.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));last=fmt.parse(stamp).getTime();}catch(Exception ignored){try{String stamp=p.optString("last_delivery_at").replace("Z","");java.text.SimpleDateFormat fmt=new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss",java.util.Locale.US);fmt.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));last=fmt.parse(stamp).getTime();}catch(Exception ignored2){}}boolean blocked=last>0&&System.currentTimeMillis()-last<43200000L;
  LinearLayout card=col();card.setPadding(dp(18),dp(18),dp(18),dp(18));card.setBackground(shape(blocked?Color.rgb(255,239,242):Color.rgb(232,248,242),20));add(root,card,-1,-2,12);
  card.addView(txt("الهاتف: "+p.optString("phone","—"),14,ink,false));card.addView(txt("المنطقة: "+p.optString("zone","—"),14,ink,false));if(!p.isNull("lat")&&!p.isNull("lng")){card.addView(txt("نقطة GPS مسجّلة ✓",13,blue,true));card.addView(txt("الإحداثيات: "+p.optDouble("lat")+", "+p.optDouble("lng"),12,muted,false));Button mapButton=btn("افتح موقع المنتفع على الخريطة");add(root,mapButton,-1,48,10);mapButton.setOnClickListener(v->openMap(p.optDouble("lat"),p.optDouble("lng"),p.optString("full_name")));}card.addView(txt("الوجبات المخصصة: "+allocated,14,ink,false));card.addView(txt("تم تسليم: "+delivered,14,ink,false));card.addView(txt("المتبقي: "+remaining,16,blue,true));
  if(blocked){long hrs=(43200000L-(System.currentTimeMillis()-last)+3599999)/3600000;add(root,txt("ممنوع التسليم الآن · قاعدة 12 ساعة · باقي "+hrs+" ساعة",14,Color.rgb(190,36,64),true),-1,-2,14);}
  Button call=btn("اتصال بالمنتفع");if(!p.isNull("phone")&&!p.optString("phone").trim().isEmpty()){add(root,call,-1,48,10);call.setOnClickListener(v->{try{startActivity(new android.content.Intent(android.content.Intent.ACTION_DIAL,android.net.Uri.fromParts("tel",p.optString("phone"),null)));}catch(Exception e){message("تعذّر فتح الاتصال");}});}
  Button next=btn("مسح البطاقة التالية");add(root,next,-1,50,12);next.setOnClickListener(v->scan());
  Button showQr=btn("عرض QR وإعادة طباعته");add(root,showQr,-1,50,14);showQr.setOnClickListener(v->qrScreen());
  EditText amount=input("عدد الوجبات",2);amount.setText(remaining>0?"1":"0");add(root,amount,-1,52,18);Button deliver=btn("تأكيد التسليم");add(root,deliver,-1,54,12);deliver.setEnabled(!blocked&&remaining>0);
  deliver.setOnClickListener(v->{int n;try{n=Integer.parseInt(amount.getText().toString());}catch(Exception e){message("أدخل عددًا صحيحًا.");return;}if(n<1||n>remaining){message("العدد يتجاوز المتبقي.");return;}new android.app.AlertDialog.Builder(this).setTitle("تأكيد التسليم").setMessage("تسليم "+n+" وجبة إلى "+p.optString("full_name")+"؟").setNegativeButton("رجوع",null).setPositiveButton("تأكيد",(dialog,which)->{deliver.setEnabled(false);io.execute(()->{try{JSONObject body=new JSONObject().put("p_person_id",p.getString("id")).put("p_quantity",n);JSONObject res=post("/rest/v1/rpc/record_iftar_delivery",body,true);currentPerson=res;runOnUiThread(()->{notifyDelivery(n);message("تم تسجيل تسليم "+n+" وجبة بنجاح.");scan();});}catch(Exception e){runOnUiThread(()->{message(errorText(e));deliver.setEnabled(true);});}});}).show();});
  Button back=btn("العودة إلى لوحة القيادة");add(root,back,-1,50,12);back.setOnClickListener(v->dashboard());
 }
 private void notifyDelivery(int n){
  try{android.app.NotificationManager nm=(android.app.NotificationManager)getSystemService(NOTIFICATION_SERVICE);
  if(Build.VERSION.SDK_INT>=33&&checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)!=android.content.pm.PackageManager.PERMISSION_GRANTED)return;
  if(Build.VERSION.SDK_INT>=26)nm.createNotificationChannel(new android.app.NotificationChannel("delivery","عمليات التسليم",android.app.NotificationManager.IMPORTANCE_DEFAULT));
  android.app.Notification.Builder b=Build.VERSION.SDK_INT>=26?new android.app.Notification.Builder(this,"delivery"):new android.app.Notification.Builder(this);
  nm.notify((int)(System.currentTimeMillis()%Integer.MAX_VALUE),b.setSmallIcon(R.drawable.association_mark).setContentTitle("تم تسجيل التسليم").setContentText(n+" وجبة · إفطار صائم 15").setAutoCancel(true).build());}catch(Exception ignored){}
 }
 private void registerScreen(){
  base();header("تسجيل منتفع جديد");EditText name=input("الاسم واللقب",1),phone=input("رقم الهاتف (اختياري)",3),meals=input("عدد الوجبات",2),zone=input("المنطقة / نقطة التوزيع",1);beneficiaryLatField=input("Latitude (اختياري)",8194);beneficiaryLngField=input("Longitude (اختياري)",8194);meals.setText("1");
  add(root,txt("معلومات المستفيد",19,ink,true),-1,-2,20);add(root,name,-1,52,10);add(root,phone,-1,52,10);add(root,meals,-1,52,10);add(root,zone,-1,52,10);add(root,beneficiaryLatField,-1,50,10);add(root,beneficiaryLngField,-1,50,10);Button locate=btn("حدّد موقع المنتفع الحالي بالـ GPS");add(root,locate,-1,48,10);locate.setOnClickListener(v->{if(Build.VERSION.SDK_INT>=23&&checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION)!=android.content.pm.PackageManager.PERMISSION_GRANTED){requestPermissions(new String[]{android.Manifest.permission.ACCESS_FINE_LOCATION,android.Manifest.permission.ACCESS_COARSE_LOCATION},BENEFICIARY_LOCATION_PERMISSION_REQUEST);}else captureBeneficiaryLocation();});
  Button save=btn("حفظ وتخصيص QR");add(root,save,-1,54,18);save.setOnClickListener(v->{if(name.getText().toString().trim().isEmpty()){message("الاسم إجباري.");return;}int qty;try{qty=Integer.parseInt(meals.getText().toString());}catch(Exception e){message("عدد الوجبات غير صحيح.");return;}if(qty<1){message("عدد الوجبات يجب أن يكون أكبر من صفر.");return;}save.setEnabled(false);io.execute(()->{try{JSONObject body=new JSONObject().put("p_full_name",name.getText().toString().trim()).put("p_phone",phone.getText().toString().trim().isEmpty()?JSONObject.NULL:phone.getText().toString().trim()).put("p_meals_allocated",qty).put("p_zone",zone.getText().toString().trim().isEmpty()?JSONObject.NULL:zone.getText().toString().trim());JSONObject res=post("/rest/v1/rpc/register_iftar_person",body,true);if(res.has("_array"))res=res.getJSONArray("_array").getJSONObject(0);String latText=beneficiaryLatField.getText().toString().trim(),lngText=beneficiaryLngField.getText().toString().trim();if(!latText.isEmpty()&&!lngText.isEmpty()){double lat=Double.parseDouble(latText),lng=Double.parseDouble(lngText);if(lat < -90||lat>90||lng < -180||lng>180)throw new Exception("الإحداثيات غير صحيحة.");JSONObject coords=new JSONObject().put("lat",lat).put("lng",lng);request("/rest/v1/iftar_people?id=eq."+URLEncoder.encode(res.getString("id"),"UTF-8"),coords,"PATCH",true);res.put("lat",lat).put("lng",lng);}currentPerson=res;runOnUiThread(()->qrScreen());}catch(Exception e){runOnUiThread(()->{message(errorText(e));save.setEnabled(true);});}});});
  Button back=btn("رجوع");add(root,back,-1,48,12);back.setOnClickListener(v->dashboard());
 }
 private void qrScreen(){base();header("بطاقة QR");try{String payload=currentPerson.getString("qr_payload");TextView name=txt(currentPerson.optString("full_name"),21,ink,true);name.setGravity(Gravity.CENTER);add(root,name,-1,-2,18);ImageView image=new ImageView(this);image.setImageBitmap(qrBitmap(payload));image.setBackground(shape(Color.WHITE,18));image.setPadding(dp(12),dp(12),dp(12),dp(12));image.setAdjustViewBounds(true);add(root,image,-1,280,12);TextView code=txt("رقم البطاقة: "+payload,13,ink,true);code.setGravity(Gravity.CENTER);add(root,code,-1,-2,12);Button print=btn("طباعة البطاقة");add(root,print,-1,52,12);print.setOnClickListener(v->printQr(payload,currentPerson.optString("full_name")));}catch(Exception e){message("تعذّر إنشاء صورة QR: "+errorText(e));}Button back=btn("العودة إلى بطاقة المستفيد");add(root,back,-1,50,12);back.setOnClickListener(v->personScreen());}
 private Bitmap qrBitmap(String payload)throws Exception{BitMatrix m=new QRCodeWriter().encode(payload,BarcodeFormat.QR_CODE,700,700);Bitmap b=Bitmap.createBitmap(700,700,Bitmap.Config.ARGB_8888);for(int x=0;x<700;x++)for(int y=0;y<700;y++)b.setPixel(x,y,m.get(x,y)?Color.BLACK:Color.WHITE);return b;}
 private void printQr(String payload,String name){Bitmap b;try{b=qrBitmap(payload);}catch(Exception e){message("تعذّرت الطباعة.");return;}PrintManager pm=(PrintManager)getSystemService(PRINT_SERVICE);pm.print("QR-"+name,new PrintDocumentAdapter(){public void onLayout(android.print.PrintAttributes oldA,android.print.PrintAttributes newA,CancellationSignal s,LayoutResultCallback cb,Bundle extras){if(s.isCanceled())return;PrintDocumentInfo info=new PrintDocumentInfo.Builder("iftar-card.pdf").setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT).setPageCount(1).build();cb.onLayoutFinished(info,true);}public void onWrite(PageRange[] pages,android.os.ParcelFileDescriptor dest,CancellationSignal s,WriteResultCallback cb){try(java.io.FileOutputStream out=new java.io.FileOutputStream(dest.getFileDescriptor())){android.graphics.pdf.PdfDocument pdf=new android.graphics.pdf.PdfDocument();android.graphics.pdf.PdfDocument.Page page=pdf.startPage(new android.graphics.pdf.PdfDocument.PageInfo.Builder(595,842,1).create());Canvas c=page.getCanvas();Paint p=new Paint(3);p.setColor(navy);p.setTextSize(25);c.drawText("جمعية رواد الخير - إفطار صائم 15",60,90,p);p.setColor(Color.BLACK);p.setTextSize(22);c.drawText(name,60,140,p);Rect dst=new Rect(95,190,500,595);c.drawBitmap(b,null,dst,p);p.setTextSize(16);c.drawText(payload,60,650,p);pdf.finishPage(page);pdf.writeTo(out);pdf.close();cb.onWriteFinished(new PageRange[]{PageRange.ALL_PAGES});}catch(Exception e){cb.onWriteFailed(e.getMessage());}}},new PrintAttributes.Builder().setMediaSize(PrintAttributes.MediaSize.ISO_A4).setResolution(new PrintAttributes.Resolution("iftar","Iftar",300,300)).setMinMargins(PrintAttributes.Margins.NO_MARGINS).build());}
 private int peopleFilter=0;
 private void peopleScreen(){peopleFilter=0;base();header("قائمة المنتفعين");searchBox=input("بحث بالاسم أو الهاتف أو المنطقة",1);add(root,searchBox,-1,50,14);LinearLayout filters=row();add(root,filters,-1,48,8);Button all=btn("الكل"),pending=btn("باقي وجبات"),done=btn("تم التسليم");filters.addView(all,new LinearLayout.LayoutParams(0,-1,1));filters.addView(pending,new LinearLayout.LayoutParams(0,-1,1));filters.addView(done,new LinearLayout.LayoutParams(0,-1,1));all.setOnClickListener(v->{peopleFilter=0;renderPeople(searchBox.getText().toString());});pending.setOnClickListener(v->{peopleFilter=1;renderPeople(searchBox.getText().toString());});done.setOnClickListener(v->{peopleFilter=2;renderPeople(searchBox.getText().toString());});content=col();add(root,content,-1,-2,12);searchBox.addTextChangedListener(new TextWatcher(){public void beforeTextChanged(CharSequence s,int st,int c,int a){}public void onTextChanged(CharSequence s,int st,int before,int count){renderPeople(s.toString());}public void afterTextChanged(Editable e){}});io.execute(()->{try{JSONObject res=request("/rest/v1/iftar_people?select=*&order=created_at.desc&limit=1000",null,"GET",true);people=res.optJSONArray("_array");if(people==null)people=new JSONArray();runOnUiThread(()->renderPeople(""));}catch(Exception e){runOnUiThread(()->message(errorText(e)));}});Button back=btn("لوحة القيادة");add(root,back,-1,50,16);back.setOnClickListener(v->dashboard());}
 private void renderPeople(String q){if(content==null)return;content.removeAllViews();if(people==null)return;for(int i=0;i<people.length();i++){JSONObject p=people.optJSONObject(i);if(p==null)continue;int allocated=p.optInt("meals_allocated"),delivered=p.optInt("meals_delivered");if(peopleFilter==1&&delivered>=allocated)continue;if(peopleFilter==2&&delivered<allocated)continue;String full=p.optString("full_name"),phone=p.optString("phone"),zone=p.optString("zone");String hay=(full+" "+phone+" "+zone+" "+p.optString("qr_payload")).toLowerCase(Locale.ROOT);if(!hay.contains(q.toLowerCase(Locale.ROOT)))continue;LinearLayout card=col();card.setPadding(dp(14),dp(14),dp(14),dp(14));card.setBackground(shape(Color.WHITE,16));add(content,card,-1,-2,8);card.addView(txt(full,16,ink,true));card.addView(txt("الهاتف: "+phone+"  ·  المنطقة: "+zone,12,muted,false));card.addView(txt("QR: "+p.optString("qr_payload"),11,blue,false));card.addView(txt("المسلّم "+p.optInt("meals_delivered")+" / "+p.optInt("meals_allocated")+" وجبة",13,ink,true));card.setOnClickListener(v->{currentPerson=p;personScreen();});}}


 private EditText donationDonor,donationAmount,donationGoods,donationQty;
 private String lastDonationJson="";
 private void donationScreen(){
  base();header("وصل تبرّع");
  add(root,txt("تسجيل تبرّع جديد",20,ink,true),-1,-2,18);
  donationDonor=input("اسم المتبرّع (اختياري)",1);
  add(root,donationDonor,-1,52,10);
  RadioGroup kind=new RadioGroup(this);kind.setOrientation(RadioGroup.VERTICAL);kind.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
  RadioButton cash=new RadioButton(this);cash.setText("تبرّع مالي");cash.setId(View.generateViewId());
  RadioButton goods=new RadioButton(this);goods.setText("تبرّع عيني / مواد");goods.setId(View.generateViewId());
  kind.addView(cash);kind.addView(goods);cash.setChecked(true);add(root,kind,-1,-2,10);
  donationAmount=input("المبلغ بالدينار التونسي",8194);
  donationGoods=input("نوع المواد المتبرّع بها",1);
  donationQty=input("الكمية (اختياري)",1);
  add(root,donationAmount,-1,52,8);add(root,donationGoods,-1,52,8);add(root,donationQty,-1,52,8);
  Runnable toggle=()->{boolean isCash=cash.isChecked();donationAmount.setVisibility(isCash?View.VISIBLE:View.GONE);donationGoods.setVisibility(isCash?View.GONE:View.VISIBLE);donationQty.setVisibility(isCash?View.GONE:View.VISIBLE);};
  kind.setOnCheckedChangeListener((g,id)->toggle.run());toggle.run();
  Button save=btn("حفظ التبرّع وإنشاء الوصل");add(root,save,-1,54,16);
  save.setOnClickListener(v->{
   String donor=donationDonor.getText().toString().trim();if(donor.isEmpty())donor="فاعل خير";
   boolean isCash=cash.isChecked();double amount=0;String goodsText=donationGoods.getText().toString().trim();int qty=0;
   try{if(isCash){amount=Double.parseDouble(donationAmount.getText().toString().trim().replace(',','.'));if(amount<=0)throw new Exception();}else{if(goodsText.isEmpty())throw new Exception();String q=donationQty.getText().toString().trim();qty=q.isEmpty()?1:Integer.parseInt(q);if(qty<1)throw new Exception();}}catch(Exception ex){message("تثبّت من المبلغ أو نوع المواد والكمية.");return;}
   final String donorName=donor;final double money=amount;final int quantity=qty;save.setEnabled(false);
   io.execute(()->{try{
    JSONObject body=new JSONObject().put("donor_name",donorName).put("donation_type",isCash?"مالي":"عيني").put("amount_tnd",isCash?money:JSONObject.NULL).put("goods_description",isCash?JSONObject.NULL:goodsText).put("quantity",isCash?JSONObject.NULL:quantity).put("received_by",uid).put("created_by",uid);
    JSONObject response=request("/rest/v1/iftar_donations",body,"POST",true);
    JSONArray arr=response.optJSONArray("_array");if(arr==null||arr.length()==0)throw new Exception("لم يتم إرجاع بيانات الوصل من قاعدة البيانات.");
    JSONObject saved=arr.getJSONObject(0);lastDonationJson=saved.toString();
    runOnUiThread(()->{save.setEnabled(true);donationReceiptScreen(saved);});
   }catch(Exception ex){runOnUiThread(()->{save.setEnabled(true);message("تعذّر حفظ التبرّع: "+errorText(ex));});}});
  });
  Button back=btn("رجوع");add(root,back,-1,48,10);back.setOnClickListener(v->dashboard());
 }
 private void donationReceiptScreen(JSONObject d){
  base();header("وصل تبرّع");
  LinearLayout paper=col();paper.setPadding(dp(20),dp(22),dp(20),dp(22));paper.setBackground(shape(Color.WHITE,12));add(root,paper,-1,-2,14);
  ImageView mark=new ImageView(this);mark.setImageResource(R.drawable.association_mark);add(paper,mark,64,64,0);TextView logo=txt("جمعية رواد الخير",23,Color.rgb(15,110,55),true);logo.setGravity(Gravity.CENTER);paper.addView(logo);
  TextView sub=txt("Association Roued Al Khair",13,Color.rgb(15,110,55),false);sub.setGravity(Gravity.CENTER);paper.addView(sub);
  TextView title=txt("وصل تبرّع",25,Color.BLACK,true);title.setGravity(Gravity.CENTER);add(paper,title,-1,-2,18);
  String number=d.optString("receipt_no","—");String date=d.optString("created_at","");if(date.length()>=10)date=date.substring(0,10);
  paper.addView(txt("رقم الوصل: "+number,15,ink,true));paper.addView(txt("التاريخ: "+date,14,ink,false));paper.addView(txt("اسم المتبرّع: "+d.optString("donor_name","فاعل خير"),15,ink,false));
  paper.addView(txt("نوع التبرّع: "+(d.optString("donation_type").equals("مالي")?"مالي":"عيني"),15,ink,false));
  if(d.optString("donation_type").equals("مالي"))paper.addView(txt("المبلغ: "+d.optString("amount_tnd")+" دينار تونسي",18,ink,true));
  else{paper.addView(txt("المواد: "+d.optString("goods_description"),15,ink,true));paper.addView(txt("الكمية: "+d.optString("quantity"),14,ink,false));}
  View line=new View(this);line.setBackgroundColor(Color.rgb(20,110,55));add(paper,line,-1,1,14);
  TextView thanks=txt("شكراً لكم على مساهمتكم ودعمكم.",16,Color.rgb(15,110,55),true);thanks.setGravity(Gravity.CENTER);add(paper,thanks,-1,-2,16);
  paper.addView(txt("إمضاء المستلم: ................................",13,ink,false));
  Button print=btn("طباعة الوصل / حفظ PDF");add(root,print,-1,54,14);print.setOnClickListener(v->printDonationReceipt(d));
  Button back=btn("رجوع للوحة القيادة");add(root,back,-1,48,10);back.setOnClickListener(v->dashboard());
 }
 private void printDonationReceipt(JSONObject d){
  PrintManager pm=(PrintManager)getSystemService(PRINT_SERVICE);
  pm.print("Donation-"+d.optString("receipt_no"),new PrintDocumentAdapter(){
   public void onLayout(PrintAttributes oldA,PrintAttributes newA,CancellationSignal s,LayoutResultCallback cb,Bundle extras){if(s.isCanceled())return;cb.onLayoutFinished(new PrintDocumentInfo.Builder("donation-receipt.pdf").setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT).setPageCount(1).build(),true);}
   public void onWrite(PageRange[] pages,android.os.ParcelFileDescriptor dest,CancellationSignal s,WriteResultCallback cb){
    android.graphics.pdf.PdfDocument pdf=new android.graphics.pdf.PdfDocument();
    try(java.io.FileOutputStream out=new java.io.FileOutputStream(dest.getFileDescriptor())){
     android.graphics.pdf.PdfDocument.Page page=pdf.startPage(new android.graphics.pdf.PdfDocument.PageInfo.Builder(595,842,1).create());Canvas canvas=page.getCanvas();Paint p=new Paint(3);
     p.setColor(Color.rgb(20,110,55));p.setStyle(Paint.Style.STROKE);p.setStrokeWidth(2);canvas.drawRoundRect(28,28,567,814,12,12,p);p.setStyle(Paint.Style.FILL);
     android.graphics.drawable.Drawable mark=getDrawable(R.drawable.association_mark);mark.setBounds(270,40,325,90);mark.draw(canvas);p.setTextAlign(Paint.Align.CENTER);p.setTypeface(Typeface.create(Typeface.DEFAULT,Typeface.BOLD));p.setTextSize(25);canvas.drawText("جمعية رواد الخير",297,116,p);p.setTextSize(14);canvas.drawText("Association Roued Al Khair",297,122,p);
     p.setColor(Color.BLACK);p.setTextSize(27);canvas.drawText("وصل تبرّع",297,190,p);p.setTextAlign(Paint.Align.RIGHT);p.setTextSize(17);
     String date=d.optString("created_at","");if(date.length()>=10)date=date.substring(0,10);
     String[] rows={"رقم الوصل: "+d.optString("receipt_no"),"التاريخ: "+date,"اسم المتبرّع: "+d.optString("donor_name","فاعل خير"),"نوع التبرّع: "+d.optString("donation_type")};
     int y=260;for(String row:rows){canvas.drawText(row,535,y,p);y+=48;}
     if(d.optString("donation_type").equals("مالي")){p.setTypeface(Typeface.create(Typeface.DEFAULT,Typeface.BOLD));canvas.drawText("المبلغ: "+d.optString("amount_tnd")+" دينار تونسي",535,y,p);y+=52;}
     else{canvas.drawText("المواد: "+d.optString("goods_description"),535,y,p);y+=48;canvas.drawText("الكمية: "+d.optString("quantity"),535,y,p);y+=52;}
     p.setColor(Color.rgb(20,110,55));p.setTextAlign(Paint.Align.CENTER);p.setTextSize(18);canvas.drawText("شكراً لكم على مساهمتكم ودعمكم",297,y+45,p);
     p.setColor(Color.BLACK);p.setTextSize(15);canvas.drawText("إمضاء المستلم: ................................",420,710,p);
     pdf.finishPage(page);pdf.writeTo(out);cb.onWriteFinished(new PageRange[]{PageRange.ALL_PAGES});
    }catch(Exception ex){cb.onWriteFailed(ex.getMessage());}finally{pdf.close();}
   }
  },new PrintAttributes.Builder().setMediaSize(PrintAttributes.MediaSize.ISO_A4).setResolution(new PrintAttributes.Resolution("iftar","Iftar",300,300)).setMinMargins(new PrintAttributes.Margins(18,18,18,18)).build());
 }
 private void donationLedgerScreen(){
  base();header("سجلّ التبرعات");TextView info=txt("جاري تحميل السجلّ…",13,muted,false);add(root,info,-1,-2,12);
  LinearLayout list=col();add(root,list,-1,-2,8);
  Button refresh=btn("تحديث السجلّ");add(root,refresh,-1,48,10);refresh.setOnClickListener(v->donationLedgerScreen());
  Button back=btn("رجوع");add(root,back,-1,48,10);back.setOnClickListener(v->dashboard());
  io.execute(()->{try{JSONObject res=request("/rest/v1/iftar_donations?select=*&order=created_at.desc&limit=500",null,"GET",true);JSONArray arr=res.optJSONArray("_array");runOnUiThread(()->{info.setText("عدد الإيصالات: "+(arr==null?0:arr.length()));if(arr!=null)for(int i=0;i<arr.length();i++){JSONObject d=arr.optJSONObject(i);if(d==null)continue;LinearLayout card=col();card.setPadding(dp(14),dp(12),dp(14),dp(12));card.setBackground(shape(Color.WHITE,14));add(list,card,-1,-2,7);card.addView(txt(d.optString("receipt_no")+" · "+d.optString("donor_name"),15,ink,true));String detail=d.optString("donation_type").equals("مالي")?d.optString("amount_tnd")+" د.ت":d.optString("goods_description")+" · "+d.optString("quantity");card.addView(txt(detail+" · "+d.optString("created_at").substring(0,10),12,muted,false));Button reprint=btn("عرض / إعادة طباعة");add(card,reprint,-1,42,8);reprint.setOnClickListener(v->donationReceiptScreen(d));}});}catch(Exception ex){runOnUiThread(()->info.setText("تعذّر تحميل السجلّ: "+errorText(ex)));}});
 }

 @Override protected void onResume(){super.onResume();if(beneficiaryMap!=null)beneficiaryMap.onResume();}
 @Override protected void onPause(){if(beneficiaryMap!=null)beneficiaryMap.onPause();super.onPause();}
 @Override protected void onDestroy(){if(beneficiaryMap!=null){beneficiaryMap.onDetach();beneficiaryMap=null;}super.onDestroy();io.shutdown();}
}