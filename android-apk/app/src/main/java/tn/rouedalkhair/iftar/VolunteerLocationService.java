package tn.rouedalkhair.iftar;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import androidx.core.app.NotificationCompat;
import org.json.JSONObject;
import java.time.Instant;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import okhttp3.*;

public class VolunteerLocationService extends Service implements LocationListener {
    public static final String ACTION_START = "tn.rouedalkhair.iftar.LOCATION_START";
    public static final String ACTION_STOP = "tn.rouedalkhair.iftar.LOCATION_STOP";
    public static final String EXTRA_TOKEN = "access_token";
    public static final String EXTRA_MEMBER_ID = "member_id";
    public static final String EXTRA_API_KEY = "supabase_api_key";
    private static final String CHANNEL = "iftar_location_tracking";
    private static final String SUPABASE = "https://srfwrnqeywlpvraysedr.supabase.co";
    private final OkHttpClient http = new OkHttpClient();
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private LocationManager locationManager;
    private String accessToken = "", memberId = "", apiKey = "";

    @Override public void onCreate() {
        super.onCreate();
        locationManager = (LocationManager)getSystemService(Context.LOCATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel c = new NotificationChannel(CHANNEL, "مشاركة موقع المتطوع", NotificationManager.IMPORTANCE_LOW);
            ((NotificationManager)getSystemService(NOTIFICATION_SERVICE)).createNotificationChannel(c);
        }
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) { stopTracking(); return START_NOT_STICKY; }
        if (intent != null) {
            accessToken = intent.getStringExtra(EXTRA_TOKEN);
            memberId = intent.getStringExtra(EXTRA_MEMBER_ID);
            apiKey = intent.getStringExtra(EXTRA_API_KEY);
        }
        if (empty(accessToken) || empty(memberId) || empty(apiKey)) { stopSelf(); return START_NOT_STICKY; }
        android.app.Notification n = new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setContentTitle("رواد الخير · مشاركة الموقع")
            .setContentText("موقعك يتحدّث أثناء التوزيع. افتح التطبيق لإيقاف المشاركة.")
            .setOngoing(true).setPriority(NotificationCompat.PRIORITY_LOW).build();
        if (Build.VERSION.SDK_INT >= 29) startForeground(15015, n, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        else startForeground(15015, n);
        try {
            if (checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) != android.content.pm.PackageManager.PERMISSION_GRANTED &&
                checkSelfPermission(android.Manifest.permission.ACCESS_COARSE_LOCATION) != android.content.pm.PackageManager.PERMISSION_GRANTED) { stopSelf(); return START_NOT_STICKY; }
            locationManager.requestLocationUpdates(LocationManager.GPS_PROVIDER, 15000L, 10f, this);
            Location last = locationManager.getLastKnownLocation(LocationManager.GPS_PROVIDER);
            if (last != null) onLocationChanged(last);
        } catch (SecurityException e) { stopSelf(); return START_NOT_STICKY; }
        return START_STICKY;
    }

    @Override public void onLocationChanged(Location location) {
        if (location == null || empty(accessToken)) return;
        io.execute(() -> {
            try {
                JSONObject row = new JSONObject().put("member_id", memberId).put("lat", location.getLatitude())
                    .put("lng", location.getLongitude()).put("accuracy", location.hasAccuracy() ? location.getAccuracy() : JSONObject.NULL)
                    .put("active", true).put("updated_at", Instant.now().toString());
                Request req = new Request.Builder().url(SUPABASE + "/rest/v1/rk_live_locations?on_conflict=member_id")
                    .addHeader("apikey", apiKey).addHeader("Authorization", "Bearer " + accessToken)
                    .addHeader("Content-Type", "application/json").addHeader("Prefer", "resolution=merge-duplicates,return=minimal")
                    .post(RequestBody.create(row.toString(), MediaType.parse("application/json"))).build();
                try (Response response = http.newCall(req).execute()) {
                    if (!response.isSuccessful()) android.util.Log.w("IftarLocation", "Upload failed: " + response.code());
                }
            } catch (Exception e) { android.util.Log.w("IftarLocation", "Upload error", e); }
        });
    }

    private void stopTracking() {
        try { locationManager.removeUpdates(this); } catch (SecurityException ignored) {}
        if (!empty(memberId) && !empty(accessToken) && !empty(apiKey)) io.execute(() -> {
            try {
                JSONObject row = new JSONObject().put("member_id", memberId).put("active", false).put("ended_at", Instant.now().toString());
                Request req = new Request.Builder().url(SUPABASE + "/rest/v1/rk_live_locations?member_id=eq." + memberId)
                    .addHeader("apikey", apiKey).addHeader("Authorization", "Bearer " + accessToken)
                    .addHeader("Content-Type", "application/json")
                    .patch(RequestBody.create(row.toString(), MediaType.parse("application/json"))).build();
                try (Response ignored = http.newCall(req).execute()) {}
            } catch (Exception e) { android.util.Log.w("IftarLocation", "Stop update failed", e); }
        });
        stopForeground(true); stopSelf();
    }
    private boolean empty(String s) { return s == null || s.isEmpty(); }
    @Override public void onDestroy() { try { locationManager.removeUpdates(this); } catch (Exception ignored) {} io.shutdown(); super.onDestroy(); }
    @Override public IBinder onBind(Intent intent) { return null; }
    @Override public void onProviderEnabled(String provider) {}
    @Override public void onProviderDisabled(String provider) {}
    @Override public void onStatusChanged(String provider, int status, Bundle extras) {}
}