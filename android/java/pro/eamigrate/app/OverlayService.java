package pro.eamigrate.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.BitmapShader;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.Shader;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.text.TextUtils;
import android.util.Base64;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import org.json.JSONObject;

/**
 * Chat-head style floating bot bubble — a round bot avatar that FLOATS
 * above every app (MetaTrader included), draggable anywhere. Long-press
 * dismisses the bubble.
 *
 * v1.8 — TAP EXPANDS IN PLACE: tapping the bubble no longer re-opens the
 * app (that yanked the trader out of MetaTrader). Instead a trade-log card
 * EXPANDS over whatever app is in front — EA picture header, the robot's
 * name, "SERVER CONNECTED" and the live trade log. Tap the ✕ (or the bubble
 * again after collapse) to fold it back. Exactly the same content as the
 * in-app popup, but native and always on top.
 *
 * v1.8 — REAL EA PICTURE: EA images are stored as base64 data URLs by the
 * portal. They are decoded directly (BitmapFactory on the base64 payload);
 * http(s) URLs still stream as before. A failure falls back to the app icon.
 *
 * Foreground service (Oreo+): runs with a minimal persistent "EA Migrate
 * Bot Running" notification so Android will NOT kill the floating window
 * while MetaTrader or another heavy app holds the foreground. The service
 * promotes to foreground before anything else, whatever the intent says —
 * the 5-second startForeground contract is never violated.
 */
public class OverlayService extends Service {
    private static OverlayService instance;

    /**
     * The application context, remembered for as long as this process lives.
     *
     * Trade alerts are fired from the WEB APP, which runs whether or not the
     * floating bubble service is alive. They used to reach the NotificationManager
     * through the static `instance` — null whenever the bubble was stopped, so
     * every alert was silently discarded in exactly the state most users are in.
     * An application context outlives the service and needs nothing running, so
     * an alert can always be posted.
     *
     * It is published by BOTH the service's own onCreate AND MainActivity, which
     * matters: a user who never turns the floating bubble on never starts this
     * service at all, so setting it only here would leave every alert with no
     * context in precisely the case that needed fixing. MainActivity is alive
     * whenever the web app can execute a trade, so its copy is the one that
     * actually guarantees delivery.
     */
    private static volatile Context lastKnownContext;

    /**
     * Publish the application context for trade alerts. Called from
     * MainActivity.onCreate and from this service's onCreate. Idempotent and
     * cheap; safe to call on either side.
     */
    public static void setNotificationContext(Context context) {
        if (context != null) {
            lastKnownContext = context.getApplicationContext();
        }
    }

    /** Where a site-relative image path (the app's own "/logo.png") lives. */
    private static final String SITE_ORIGIN = "https://eamigratepro.vercel.app";
    /** Pixels: the bubble is 56dp and the card header 170dp — bigger is waste. */
    private static final int MAX_DIMENSION = 512;

    private WindowManager wm;
    private View bubble;
    private String lastLine = "";
    private String imageUrl;
    private String eaName = "EA Migrate";

    /** Expanded trade-log card state. */
    private View expanded;
    private LinearLayout expandedLogList;
    private ScrollView expandedScroll;
    private TextView expandedStatusPill;
    private TextView expandedTerminalStatus;
    private boolean expandedCursorOn = true;
    private final Handler blinkHandler = new Handler(Looper.getMainLooper());
    private final Deque<String> logHistory = new ArrayDeque<>();
    private final Deque<String> logKinds = new ArrayDeque<>();
    private static final int MAX_LOG_LINES = 50;

    // ── Card palette. A system overlay cannot read the WebView's CSS theme
    // tokens, so these mirror the dark theme the app ships (same values the
    // round bubble already used). ──
    private static final int CARD_BG = Color.parseColor("#0B1020");
    private static final int CARD_BORDER = Color.parseColor("#2E3550");
    private static final int TERM_BG = Color.parseColor("#070B16");
    private static final int TERM_BORDER = Color.parseColor("#2E3550");
    private static final int TEXT_MAIN = Color.parseColor("#E5E7EB");
    private static final int TEXT_MUTED = Color.parseColor("#9CA3AF");
    private static final int ACCENT = Color.parseColor("#A020F0");
    private static final int OK_COLOR = Color.parseColor("#4ADE80");
    private static final int WARN_COLOR = Color.parseColor("#F97316");
    private static final int ERR_COLOR = Color.parseColor("#F87171");

    // ── Card labels — the same words the web popup shows. ──
    private static final String LBL_ACTIVE = "ACTIVE";
    private static final String LBL_STOPPED = "STOPPED";
    private static final String LBL_RUNNING = "EA RUNNING";
    private static final String LBL_EA_STOPPED = "EA STOPPED";
    private static final String LBL_TERMINAL = "EA MIGRATE TERMINAL";
    private static final String LBL_START = "START";
    private static final String LBL_LIVE = "LIVE";
    private static final String LBL_SCANNER = "SCANNER";
    private static final String LBL_STOP_EA = "STOP EA";
    private static final String LBL_SCRIPT = "SCRIPT";
    private static final String LBL_PROMPT = ">";
    private static final String LBL_CURSOR = "▋";

    /** Actions tapped on the native card that the web app must run. */
    public interface BotActionListener {
        void onBotAction(String action);
    }

    private static volatile BotActionListener botActionListener;

    public static void setBotActionListener(BotActionListener listener) {
        botActionListener = listener;
    }

    /** Trade-executed notification channel (Oreo+). */
    private static final String TRADE_EXECUTED_CHANNEL = "eamigrate_trade_executed";
    private static final int TRADE_NOTIFICATION_ID = 2001;

    /**
     * Monotonic counter behind the per-trade notification id.
     *
     * Each fill posts under its OWN id so several alerts can sit in the shade at
     * once instead of each one replacing the last. It starts at the old fixed id
     * so ids cannot collide with anything else this app posts, and wraps well
     * clear of zero: Android treats an id change as a new notification, and a
     * wrap onto a live id would silently overwrite an older alert instead.
     */
    private static final java.util.concurrent.atomic.AtomicInteger tradeNotificationSeq =
            new java.util.concurrent.atomic.AtomicInteger(TRADE_NOTIFICATION_ID);

    /** The next free per-trade notification id. */
    private static int nextTradeNotificationId() {
        int id = tradeNotificationSeq.incrementAndGet();
        if (id <= 0) {
            // Overflowed to a non-positive value — restart well clear of both
            // the base id and zero rather than posting under an invalid id.
            tradeNotificationSeq.set(TRADE_NOTIFICATION_ID);
            id = TRADE_NOTIFICATION_ID;
        }
        return id;
    }

    /**
     * Push a foreground notification to the phone when the bot executes a
     * trade. Uses the Algohost palette: red for losses, amber for pending,
     * green for wins — exactly the same tokens as the web theme.
     *
     * THE CONTEXT MUST NOT BE THE SERVICE. This used to resolve its
     * NotificationManager from the static `instance`, which exists only while
     * the floating bubble is running and is nulled in onDestroy. So with the
     * bubble stopped — the normal state for anyone who has not turned it on —
     * every trade alert was dropped on the floor with no error and no
     * notification. Trades execute from the web app regardless of the bubble,
     * so the alerts have to as well. The application context is used instead;
     * it lives exactly as long as the process and needs no service running.
     */
    public static void showTradeNotification(String eaName, String tradeText) {
        try {
            Context context = instance != null ? instance : lastKnownContext;
            if (context == null) {
                android.util.Log.e("EAMIGRATE", "trade alert skipped: no context available");
                return;
            }
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) return;

            // Ensure the channel exists.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationChannel channel = new NotificationChannel(
                        TRADE_EXECUTED_CHANNEL,
                        "Trade executed",
                        NotificationManager.IMPORTANCE_HIGH); // HIGH — the phone must see it immediately
                channel.setDescription("Alerts the user when EA Migrate fills a trade");
                channel.setShowBadge(true);
                // Algohost accent colour: the green/red/amber palette the app uses.
                channel.setLightColor(Color.parseColor("#E11D48"));
                channel.enableLights(true);
                manager.createNotificationChannel(channel);
            }

            // Big-text body so the status is legible from the lock screen.
            String[] parts = tradeText.split("\n", 2);
            // Never post a null or blank title: the lock screen would show an
            // empty header, and the EA name is the one thing that identifies
            // which robot traded.
            String robot = eaName != null && !eaName.trim().isEmpty() ? eaName.trim() : "EA Migrate";
            String title = parts.length > 0 && !parts[0].trim().isEmpty() ? parts[0] : robot;
            String body = parts.length > 1 && !parts[1].trim().isEmpty()
                    ? parts[1]
                    : "Trade executed: " + tradeText;

            // Built from `context`, NOT from `instance`: the channel-aware
            // constructor needs a live Context and `instance` is null whenever
            // the bubble is stopped, which is when most alerts arrive.
            Notification notification = new Notification.Builder(context, TRADE_EXECUTED_CHANNEL)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new Notification.BigTextStyle().bigText(body))
                    .setSmallIcon(android.R.drawable.ic_dialog_info)
                    .setOngoing(false)
                    // Algohost red — the trade is live and it moved.
                    .setColor(Color.parseColor("#E11D48"))
                    // HIGH so it heads-up over MetaTrader, and DEFAULT_ALL so it
                    // buzzes and flashes on devices/OEM skins that ignore the
                    // builder hint. The CHANNEL's IMPORTANCE_HIGH is what
                    // actually governs on Oreo+, so both are set deliberately.
                    .setPriority(Notification.PRIORITY_HIGH)
                    .setDefaults(Notification.DEFAULT_ALL)
                    .setAutoCancel(true)
                    .build();
            // A PER-TRADE ID, not one shared id. Posting every alert under the
            // same id REPLACED the previous notification, so a run of three
            // fills left the phone showing only the last one and the trader
            // could not tell how many had gone through.
            manager.notify(nextTradeNotificationId(), notification);
        } catch (Throwable t) {
            // Never crash the foreground service on a bad notification.
            android.util.Log.e("EAMIGRATE", "showTradeNotification failed: " + t);
        }
    }

    public static void push(String line) {
        push(line, "info");
    }

    public static void push(String line, String kind) {
        if (instance != null) {
            instance.setLine(line, kind);
        }
    }

    /**
     * Capture the application context and register the trade-alert channel.
     *
     * The channel is created here AND in MainActivity: this service only runs
     * while the bubble is up, so on its own a channel created here would not
     * exist for a trade that fires with no bubble running. MainActivity's copy
     * covers that case. createNotificationChannel() is idempotent per id, so
     * the two calls are safe — but the id, name and IMPORTANCE must match,
     * because a second call with different importance is IGNORED for an
     * existing channel rather than reconfiguring it.
     */
    @Override
    public void onCreate() {
        super.onCreate();
        setNotificationContext(this);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                NotificationManager manager = getSystemService(NotificationManager.class);
                if (manager != null && manager.getNotificationChannel(TRADE_EXECUTED_CHANNEL) == null) {
                    NotificationChannel channel = new NotificationChannel(
                            TRADE_EXECUTED_CHANNEL,
                            "Trade executed",
                            NotificationManager.IMPORTANCE_HIGH);
                    channel.setDescription("Alerts the user when EA Migrate fills a trade");
                    channel.enableLights(true);
                    channel.setLightColor(Color.parseColor("#E11D48"));
                    manager.createNotificationChannel(channel);
                }
            } catch (Throwable t) {
                android.util.Log.e("EAMIGRATE", "channel setup failed: " + t);
            }
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // Oreo+ requires a call to startForeground() within ~5s of
        // startForegroundService() — promote FIRST, whatever the intent says,
        // so a stop request can never crash with ForegroundServiceDidNotStart.
        // v1.7 HARDENING: a missing FOREGROUND_SERVICE permission (or a
        // SecurityException from OEM-specific foreground-service rules) used
        // to CRASH the whole app — "EA Migrate keeps stopping" right after
        // license activation, repeatedly, because the service is sticky.
        // The bubble now degrades to "not shown" instead of ever crashing.
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                promoteToForeground();
            }
        } catch (Exception e) {
            android.util.Log.e("EAMIGRATE", "startForeground failed — bubble disabled this session: " + e);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (intent != null && intent.getBooleanExtra("stop", false)) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                stopForeground(true); // drop the notification before stopping
            }
            stopSelf();
            return START_NOT_STICKY;
        }
        if (intent != null && intent.hasExtra("log")) {
            setLine(intent.getStringExtra("log"));
            return START_STICKY;
        }
        // THE ANALYSIS CARD ON ITS OWN.
        // The web app can float the traded signal over MetaTrader without a
        // bot bubble, so this intent shows the card and returns BEFORE show()
        // — starting a bubble the trader never asked for would put a stray
        // chat-head on their screen. The service still promotes to foreground
        // above, which is what keeps the card alive over other apps.
        if (intent != null && intent.hasExtra("analysis")) {
            expandAnalysisCard(intent.getStringExtra("analysis"));
            return START_NOT_STICKY;
        }
        // THE EXECUTION CARD ON ITS OWN — same reasoning as the analysis card:
        // it is shown over MetaTrader and returns before show(), so a trade
        // result never puts a stray chat-head on the screen.
        if (intent != null && intent.hasExtra("result")) {
            expandResultCard(intent.getStringExtra("result"));
            return START_NOT_STICKY;
        }
        if (intent != null && intent.hasExtra("image")) {
            imageUrl = intent.getStringExtra("image");
        }
        if (intent != null && intent.hasExtra("name")) {
            String name = intent.getStringExtra("name");
            if (name != null && !name.trim().isEmpty()) {
                eaName = name.trim();
            }
        }
        show();
        return START_STICKY;
    }

    /**
     * Minimal persistent "EA Migrate Bot Running" notification (Oreo+).
     * Foreground status is what stops Android from killing the floating
     * window while MetaTrader or another heavy app holds the foreground.
     */
    private void promoteToForeground() {
        String channelId = "eamigrate_bot";
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        NotificationChannel channel = new NotificationChannel(
                channelId,
                "EA Migrate Bot Running",
                NotificationManager.IMPORTANCE_LOW); // silent — no sound/vibration while trading
        channel.setDescription("Keeps the floating bot bubble alive over other apps");
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
        Notification notification = new Notification.Builder(this, channelId)
                .setContentTitle("EA Migrate Bot Running")
                .setContentText("Your bot bubble is floating over other apps")
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setOngoing(true)
                .build();
        startForeground(1001, notification);
    }

    private void setLine(final String line) {
        setLine(line, "info");
    }

    private void setLine(final String line, final String kind) {
        lastLine = line == null ? "" : line;
        final String safeKind = kind == null ? "info" : kind;
        new Handler(Looper.getMainLooper()).post(new Runnable() {
            @Override
            public void run() {
                if (!lastLine.trim().isEmpty()) {
                    synchronized (logHistory) {
                        logHistory.addLast(lastLine);
                        logKinds.addLast(safeKind);
                        while (logHistory.size() > MAX_LOG_LINES) {
                            logHistory.removeFirst();
                            if (!logKinds.isEmpty()) logKinds.removeFirst();
                        }
                    }
                }
                if (expandedLogList != null) {
                    rebuildExpandedLog();
                }
            }
        });
    }

    /** Blinking block cursor on the newest terminal line. */
    private final Runnable blinkRunnable = new Runnable() {
        @Override
        public void run() {
            if (expanded == null || expandedLogList == null) return;
            expandedCursorOn = !expandedCursorOn;
            rebuildExpandedLog(false);
            blinkHandler.postDelayed(this, 530);
        }
    };

    /** Re-render the expanded card's terminal lines from history. */
    private void rebuildExpandedLog() {
        rebuildExpandedLog(true);
    }

    /** Re-render the terminal; scroll to the newest line only when asked. */
    private void rebuildExpandedLog(boolean follow) {
        if (expandedLogList == null) return;
        expandedLogList.removeAllViews();
        List<String> lines = new ArrayList<>();
        List<String> kinds = new ArrayList<>();
        synchronized (logHistory) {
            lines.addAll(logHistory);
            kinds.addAll(logKinds);
        }
        if (lines.isEmpty()) {
            SpannableStringBuilder empty = new SpannableStringBuilder();
            empty.append(LBL_PROMPT).append(" ");
            empty.setSpan(new ForegroundColorSpan(TEXT_MUTED), 0, empty.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            if (expandedCursorOn) {
                int start = empty.length();
                empty.append(LBL_CURSOR);
                empty.setSpan(new ForegroundColorSpan(TEXT_MUTED), start, empty.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            }
            expandedLogList.addView(terminalRow(empty));
        }
        for (int i = 0; i < lines.size(); i++) {
            String text = lines.get(i);
            String kind = i < kinds.size() ? kinds.get(i) : "info";
            int color = kindColor(kind);
            SpannableStringBuilder row = new SpannableStringBuilder();
            row.append(LBL_PROMPT).append(" ");
            row.setSpan(new ForegroundColorSpan(TEXT_MUTED), 0, row.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            int start = row.length();
            row.append(text);
            row.setSpan(new ForegroundColorSpan(color), start, row.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            if (i == lines.size() - 1 && expandedCursorOn) {
                int cursorStart = row.length();
                row.append(" ").append(LBL_CURSOR);
                row.setSpan(new ForegroundColorSpan(color), cursorStart, row.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            }
            expandedLogList.addView(terminalRow(row));
        }
        if (follow && expandedScroll != null) {
            final ScrollView scroll = expandedScroll;
            scroll.post(new Runnable() {
                @Override
                public void run() {
                    scroll.fullScroll(View.FOCUS_DOWN);
                }
            });
        }
    }

    /** One terminal line (monospace, wrapped). */
    private TextView terminalRow(CharSequence text) {
        TextView row = new TextView(this);
        row.setText(text);
        row.setTextSize(11f);
        row.setTypeface(Typeface_MONOSPACE());
        row.setLineSpacing(0, 1.15f);
        row.setPadding(0, dp(1), 0, dp(1));
        row.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        return row;
    }

    private static int kindColor(String kind) {
        if ("ok".equals(kind)) return OK_COLOR;
        if ("warn".equals(kind)) return WARN_COLOR;
        if ("error".equals(kind)) return ERR_COLOR;
        return TEXT_MAIN;
    }

    /** A rounded surface with an optional thin outline. */
    private GradientDrawable surface(int color, int radiusDp, int strokeDp, int strokeColor) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setCornerRadius(dp(radiusDp));
        d.setColor(color);
        if (strokeDp > 0) d.setStroke(dp(strokeDp), strokeColor);
        return d;
    }

    /** One equal-width pill used by the card's action and control rows. */
    private TextView cardPill(String label, int bg, int border, int textColor) {
        TextView pill = new TextView(this);
        pill.setText(label);
        pill.setAllCaps(true);
        pill.setTextSize(10f);
        pill.setLetterSpacing(0.08f);
        pill.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        pill.setTextColor(textColor);
        pill.setGravity(Gravity.CENTER);
        pill.setSingleLine(true);
        pill.setEllipsize(TextUtils.TruncateAt.END);
        pill.setPadding(dp(2), 0, dp(2), 0);
        pill.setBackground(surface(bg, 999, border == 0 ? 0 : 1, border));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(38), 1f);
        lp.leftMargin = dp(3);
        lp.rightMargin = dp(3);
        pill.setLayoutParams(lp);
        return pill;
    }

    /** Drag the centred card by its header or banner; buttons stay tappable. */
    private void attachCardDrag(View handle, final LinearLayout card,
                                final WindowManager.LayoutParams cardParams, final int width) {
        handle.setOnTouchListener(new View.OnTouchListener() {
            float downX, downY;
            int startX, startY;
            boolean moved;
            @Override
            public boolean onTouch(View v, MotionEvent event) {
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        downX = event.getRawX();
                        downY = event.getRawY();
                        startX = cardParams.x;
                        startY = cardParams.y;
                        moved = false;
                        return true;
                    case MotionEvent.ACTION_MOVE: {
                        float dx = event.getRawX() - downX;
                        float dy = event.getRawY() - downY;
                        if (!moved && Math.hypot(dx, dy) > dp(6)) moved = true;
                        if (moved) {
                            android.util.DisplayMetrics dm = getResources().getDisplayMetrics();
                            int maxX = Math.max(0, (dm.widthPixels - width) / 2);
                            int maxY = Math.max(dp(60), dm.heightPixels / 2 - dp(80));
                            cardParams.x = Math.max(-maxX, Math.min(maxX, startX + (int) dx));
                            cardParams.y = Math.max(-maxY, Math.min(maxY, startY + (int) dy));
                            try {
                                wm.updateViewLayout(card, cardParams);
                            } catch (Exception ignored) {
                            }
                        }
                        return true;
                    }
                    default:
                        return true;
                }
            }
        });
    }

    /**
     * START / STOP EA / LIVE / SCANNER tapped on the native card.
     *
     * START and STOP go straight to the app's own JS control bus when
     * MainActivity is alive (no screen jump). LIVE and SCANNER, and any action
     * with the activity gone, ride an Intent so the app comes forward and
     * replays the action after the page loads.
     */
    private void dispatchBotAction(String action) {
        BotActionListener listener = botActionListener;
        if (listener != null && ("start".equals(action) || "stop".equals(action))) {
            try {
                listener.onBotAction(action);
                return;
            } catch (Throwable t) {
                android.util.Log.e("EAMIGRATE", "bot action hand-off failed: " + t);
            }
        }
        try {
            Intent intent = new Intent(this, MainActivity.class);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            intent.putExtra("eamp_action", action);
            startActivity(intent);
        } catch (Throwable t) {
            android.util.Log.e("EAMIGRATE", "could not open app for action: " + t);
        }
    }

    /** Small helper so the monospace typeface reads cleanly above. */
    private static android.graphics.Typeface Typeface_MONOSPACE() {
        return android.graphics.Typeface.MONOSPACE;
    }

    private void show() {
        if (bubble != null) {
            return;
        }
        instance = this;
        wm = (WindowManager) getSystemService(WINDOW_SERVICE);

        final FrameLayout container = new FrameLayout(this);
        container.setLayoutParams(new FrameLayout.LayoutParams(dp(62), dp(62)));

        final ImageView bot = new ImageView(this);
        FrameLayout.LayoutParams imageParams =
                new FrameLayout.LayoutParams(dp(56), dp(56), Gravity.CENTER);
        bot.setLayoutParams(imageParams);
        bot.setScaleType(ImageView.ScaleType.CENTER_CROP);
        GradientDrawable ring = new GradientDrawable();
        ring.setShape(GradientDrawable.OVAL);
        ring.setColor(Color.parseColor("#0A0F1E"));
        ring.setStroke(dp(3), Color.parseColor("#2E5BFF"));
        // Red = the accent used for trades, errors and the primary UI identity.
        bot.setBackground(ring);
        bot.setClipToOutline(true);
        container.addView(bot);
        loadBitmap(bot);

        final View dot = new View(this);
        FrameLayout.LayoutParams dotParams =
                new FrameLayout.LayoutParams(dp(13), dp(13), Gravity.BOTTOM | Gravity.END);
        dotParams.setMargins(0, 0, dp(2), dp(2));
        dot.setLayoutParams(dotParams);
        GradientDrawable dotBg = new GradientDrawable();
        dotBg.setShape(GradientDrawable.OVAL);
        dotBg.setColor(Color.parseColor("#22C55E"));
        dot.setBackground(dotBg);
        // Amber — status/feature highlights behind the green dot.
        container.addView(dot);

        // Single-line log under the avatar is dropped in v1.8 — the avatar
        // stays clean; the full log lives in the expanded card.

        final WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                dp(62),
                dp(62),
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.TOP | Gravity.START;
        params.x = dp(12);
        params.y = dp(320);

        // Drag model: TOTAL displacement from the original press decides what
        // a release means. Per-event deltas miss slow drags (each event moves
        // only 2–3px, never crossing a per-event threshold, so the gesture
        // was misread as a long-press and the bubble DISAPPEARED mid-drag).
        final float[] origin = new float[2];       // where the finger went down
        final float[] last = new float[2];         // previous event position
        final boolean[] dragged = new boolean[1];  // total displacement > slop
        final long[] downAt = new long[1];
        final int touchSlop = dp(8);
        container.setOnTouchListener(new View.OnTouchListener() {
            @Override
            public boolean onTouch(View v, MotionEvent event) {
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        origin[0] = event.getRawX();
                        origin[1] = event.getRawY();
                        last[0] = origin[0];
                        last[1] = origin[1];
                        dragged[0] = false;
                        downAt[0] = System.currentTimeMillis();
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        float dx = event.getRawX() - last[0];
                        float dy = event.getRawY() - last[1];
                        last[0] = event.getRawX();
                        last[1] = event.getRawY();
                        params.x += (int) dx;
                        params.y += (int) dy;
                        // TOTAL displacement from the press point marks this
                        // gesture as a drag — however SLOWLY the finger moves.
                        float totalDx = event.getRawX() - origin[0];
                        float totalDy = event.getRawY() - origin[1];
                        if (Math.hypot(totalDx, totalDy) > touchSlop) {
                            dragged[0] = true;
                        }
                        // Clamp inside the screen: the bubble lands exactly
                        // where the finger leaves it and STAYS there.
                        android.util.DisplayMetrics dm = getResources().getDisplayMetrics();
                        params.x = Math.max(4, Math.min(params.x, dm.widthPixels - dp(66)));
                        params.y = Math.max(4, Math.min(params.y, dm.heightPixels - dp(66)));
                        try {
                            wm.updateViewLayout(container, params);
                        } catch (Exception ignored) {
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                        long held = System.currentTimeMillis() - downAt[0];
                        if (dragged[0]) {
                            // A DRAG — any duration, any speed — just moves
                            // the bubble. It rests where dropped. Never
                            // dismisses, never expands.
                        } else if (held > 600) {
                            // Long-press (finger held still) dismisses.
                            stopSelf();
                        } else {
                            // TAP = expand the trade-log card IN PLACE, over
                            // whatever app is in front. Never re-open the app.
                            toggleExpanded();
                        }
                        return true;
                    case MotionEvent.ACTION_CANCEL:
                        // A system steal (notification shade, home gesture)
                        // ends the gesture like a drop — no dismissal.
                        return true;
                    default:
                        return false;
                }
            }
        });

        try {
            wm.addView(container, params);
        } catch (Exception e) {
            // No overlay permission after all, or the OEM blocked the window:
            // never crash — just don't show the bubble.
            android.util.Log.e("EAMIGRATE", "bubble addView failed: " + e);
            stopSelf();
            return;
        }
        bubble = container;
    }

    /** Tap bubble → show the expanded trade-log card; ✕ on the card closes it. */
    private void toggleExpanded() {
        if (expanded == null) {
            expandCard();
        }
        // While expanded the bubble is hidden, and the card NEVER folds on a
        // tap — only the ✕ zone closes it (the owner wants it to stay showing).
    }

    /**
     * THE EXPANDED BOT CARD — the same 6 sections as the in-app web popup:
     *   1. header row (live status pill + round close)
     *   2. EA banner (130dp picture, EA name centred in bold spaced uppercase)
     *   3. action row (START · LIVE · SCANNER)
     *   4. control row (STOP EA danger outline · SCRIPT selected · LIVE outline)
     *   5. terminal well ("<APP NAME> TERMINAL", state dot, monospace log,
     *      blinking block cursor)
     * It is centred over whatever app is in front (MetaTrader included).
     */
    private void expandCard() {
        if (expanded != null || wm == null) return;
        try {
            android.util.DisplayMetrics dm = getResources().getDisplayMetrics();
            final int width = Math.min((int) (dm.widthPixels * 0.92f), dp(420));

            // ── Card surface: centred, deep rounded, thin border ──
            final LinearLayout card = new LinearLayout(this);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setPadding(dp(14), dp(14), dp(14), dp(14));
            card.setBackground(surface(CARD_BG, 28, 1, CARD_BORDER));
            card.setClipToOutline(true);
            card.setElevation(dp(10));

            // ── 1. Header row — live status pill + round close ──
            LinearLayout headerRow = new LinearLayout(this);
            headerRow.setOrientation(LinearLayout.HORIZONTAL);
            headerRow.setGravity(Gravity.CENTER_VERTICAL);

            expandedStatusPill = new TextView(this);
            expandedStatusPill.setText("● " + LBL_ACTIVE);
            expandedStatusPill.setTextSize(10f);
            expandedStatusPill.setAllCaps(true);
            expandedStatusPill.setLetterSpacing(0.14f);
            expandedStatusPill.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
            expandedStatusPill.setTextColor(ACCENT);
            expandedStatusPill.setBackground(surface(Color.parseColor("#1B1240"), 999, 1, ACCENT));
            expandedStatusPill.setPadding(dp(12), dp(5), dp(12), dp(5));
            headerRow.addView(expandedStatusPill);

            View headerSpacer = new View(this);
            headerRow.addView(headerSpacer, new LinearLayout.LayoutParams(0, 1, 1f));

            final TextView close = new TextView(this);
            close.setText("✕");
            close.setTextSize(14f);
            close.setTextColor(TEXT_MAIN);
            close.setGravity(Gravity.CENTER);
            close.setBackground(surface(Color.parseColor("#151A2C"), 999, 1, TERM_BORDER));
            headerRow.addView(close, new LinearLayout.LayoutParams(dp(36), dp(36)));
            card.addView(headerRow, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

            // ── 2. EA banner — picture with the EA name centred near the top ──
            FrameLayout banner = new FrameLayout(this);
            banner.setBackground(surface(TERM_BG, 16, 1, TERM_BORDER));
            banner.setClipToOutline(true);

            final ImageView hero = new ImageView(this);
            hero.setScaleType(ImageView.ScaleType.CENTER_CROP);
            hero.setLayoutParams(new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
            banner.addView(hero);
            loadBitmapInto(hero);

            View scrim = new View(this);
            scrim.setBackground(new GradientDrawable(
                    GradientDrawable.Orientation.TOP_BOTTOM,
                    new int[] {
                            Color.parseColor("#B3000000"),
                            Color.parseColor("#33000000"),
                            Color.parseColor("#99000000")
                    }));
            scrim.setLayoutParams(new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
            banner.addView(scrim);

            TextView name = new TextView(this);
            name.setText(eaName == null ? "" : eaName.trim().toUpperCase(java.util.Locale.US));
            name.setTextSize(17f);
            name.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
            name.setLetterSpacing(0.22f);
            name.setTextColor(Color.WHITE);
            name.setGravity(Gravity.CENTER_HORIZONTAL);
            name.setMaxLines(2);
            name.setEllipsize(TextUtils.TruncateAt.END);
            name.setShadowLayer(dp(4), 0, dp(1), Color.BLACK);
            FrameLayout.LayoutParams nameLp = new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    FrameLayout.LayoutParams.WRAP_CONTENT,
                    Gravity.TOP);
            nameLp.setMargins(dp(12), dp(12), dp(12), 0);
            banner.addView(name, nameLp);

            LinearLayout.LayoutParams bannerLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, dp(130));
            bannerLp.topMargin = dp(12);
            card.addView(banner, bannerLp);

            // ── 3. Action row — START · LIVE · SCANNER ──
            LinearLayout actions = new LinearLayout(this);
            actions.setOrientation(LinearLayout.HORIZONTAL);
            final TextView startBtn = cardPill(
                    LBL_START, Color.parseColor("#1E2A5A"), ACCENT, Color.parseColor("#E9D5FF"));
            // The bubble only exists while the bot runs, so START is disabled.
            startBtn.setAlpha(0.45f);
            startBtn.setEnabled(false);
            actions.addView(startBtn);
            final TextView liveAction = cardPill(LBL_LIVE, Color.parseColor("#151A2C"), TERM_BORDER, TEXT_MAIN);
            actions.addView(liveAction);
            final TextView scannerAction = cardPill(
                    LBL_SCANNER, Color.parseColor("#151A2C"), TERM_BORDER, TEXT_MAIN);
            actions.addView(scannerAction);
            LinearLayout.LayoutParams actionsLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            actionsLp.topMargin = dp(12);
            card.addView(actions, actionsLp);

            // ── 4. Control row — STOP EA (danger outline) · SCRIPT (selected) · LIVE ──
            LinearLayout controls = new LinearLayout(this);
            controls.setOrientation(LinearLayout.HORIZONTAL);
            final TextView stopBtn = cardPill(LBL_STOP_EA, Color.TRANSPARENT, ERR_COLOR, ERR_COLOR);
            controls.addView(stopBtn);
            final TextView scriptBtn = cardPill(LBL_SCRIPT, ACCENT, ACCENT, Color.WHITE);
            controls.addView(scriptBtn);
            final TextView liveControl = cardPill(LBL_LIVE, Color.TRANSPARENT, TERM_BORDER, TEXT_MAIN);
            controls.addView(liveControl);
            LinearLayout.LayoutParams controlsLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            controlsLp.topMargin = dp(8);
            card.addView(controls, controlsLp);

            // ── 5. Terminal well — title row, state dot, scrolling log ──
            LinearLayout terminal = new LinearLayout(this);
            terminal.setOrientation(LinearLayout.VERTICAL);
            terminal.setBackground(surface(TERM_BG, 18, 1, TERM_BORDER));
            terminal.setClipToOutline(true);

            LinearLayout terminalHeader = new LinearLayout(this);
            terminalHeader.setOrientation(LinearLayout.HORIZONTAL);
            terminalHeader.setGravity(Gravity.CENTER_VERTICAL);
            terminalHeader.setPadding(dp(12), dp(8), dp(12), dp(8));

            TextView terminalTitle = new TextView(this);
            terminalTitle.setText(LBL_TERMINAL);
            terminalTitle.setTextSize(9f);
            terminalTitle.setLetterSpacing(0.18f);
            terminalTitle.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
            terminalTitle.setTextColor(TEXT_MUTED);
            terminalTitle.setSingleLine(true);
            terminalTitle.setEllipsize(TextUtils.TruncateAt.END);
            terminalHeader.addView(terminalTitle, new LinearLayout.LayoutParams(
                    0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

            expandedTerminalStatus = new TextView(this);
            expandedTerminalStatus.setText("● " + LBL_RUNNING);
            expandedTerminalStatus.setTextSize(9f);
            expandedTerminalStatus.setLetterSpacing(0.1f);
            expandedTerminalStatus.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
            expandedTerminalStatus.setTextColor(OK_COLOR);
            terminalHeader.addView(expandedTerminalStatus);
            terminal.addView(terminalHeader, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

            View divider = new View(this);
            divider.setBackgroundColor(TERM_BORDER);
            terminal.addView(divider, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, dp(1)));

            expandedScroll = new ScrollView(this);
            expandedScroll.setVerticalScrollBarEnabled(true);
            expandedScroll.setFillViewport(true);
            expandedLogList = new LinearLayout(this);
            expandedLogList.setOrientation(LinearLayout.VERTICAL);
            expandedLogList.setPadding(dp(12), dp(6), dp(12), dp(8));
            expandedScroll.addView(expandedLogList, new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT));
            terminal.addView(expandedScroll, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, dp(150)));

            LinearLayout.LayoutParams terminalLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            terminalLp.topMargin = dp(10);
            card.addView(terminal, terminalLp);

            // ── Window: centred over the app in front ──
            final WindowManager.LayoutParams cardParams = new WindowManager.LayoutParams(
                    width,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                    PixelFormat.TRANSLUCENT);
            cardParams.gravity = Gravity.CENTER;

            wm.addView(card, cardParams);
            expanded = card;
            // While expanded, the round bubble hides — the card takes over.
            if (bubble != null) {
                bubble.setVisibility(View.GONE);
            }

            close.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    collapseExpanded();
                }
            });
            stopBtn.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    if (expandedStatusPill != null) {
                        expandedStatusPill.setText("● " + LBL_STOPPED);
                        expandedStatusPill.setTextColor(TEXT_MUTED);
                        expandedStatusPill.setBackground(surface(Color.parseColor("#151A2C"), 999, 1, TERM_BORDER));
                    }
                    if (expandedTerminalStatus != null) {
                        expandedTerminalStatus.setText("● " + LBL_EA_STOPPED);
                        expandedTerminalStatus.setTextColor(TEXT_MUTED);
                    }
                    dispatchBotAction("stop");
                }
            });
            scriptBtn.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    rebuildExpandedLog(true);
                }
            });
            liveAction.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    collapseExpanded();
                    dispatchBotAction("live");
                }
            });
            scannerAction.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    collapseExpanded();
                    dispatchBotAction("scanner");
                }
            });
            liveControl.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    collapseExpanded();
                    dispatchBotAction("live");
                }
            });

            // Drag from the header or the banner; buttons stay tappable.
            attachCardDrag(headerRow, card, cardParams, width);
            attachCardDrag(banner, card, cardParams, width);

            expandedCursorOn = true;
            rebuildExpandedLog(true);
            blinkHandler.removeCallbacks(blinkRunnable);
            blinkHandler.postDelayed(blinkRunnable, 530);
        } catch (Exception e) {
            android.util.Log.e("EAMIGRATE", "expand card failed: " + e);
            expanded = null;
            expandedLogList = null;
            expandedScroll = null;
        }
    }

    // ────────────────────────────────────────────────────────────────────────
    // AI TRADE ANALYSIS CARD — the rounded card that floats over MetaTrader
    // ────────────────────────────────────────────────────────────────────────

    /**
     * Tap handler for the card's Execute button.
     *
     * Implemented by MainActivity, which hands the tap BACK to the WebView.
     * The native card must never place an order itself: the web app owns the
     * saved MT5 account, the risk checks and the bridge call. The card only
     * displays what the live-candle analysis already produced and reports the
     * trader's tap.
     */
    public interface AnalysisActionListener {
        void onExecute(String signalJson);
    }

    private static volatile AnalysisActionListener analysisActionListener;

    public static void setAnalysisActionListener(AnalysisActionListener listener) {
        analysisActionListener = listener;
    }

    /** The currently floating analysis card, if any. */
    private View analysisCard;

    /**
     * Show the analysis card on an ALREADY RUNNING service.
     *
     * Returns false when the service is not up, so the caller can start it
     * with the "analysis" extra rather than the card silently never appearing
     * (which the trader would report as "the popup is broken").
     */
    public static boolean showAnalysisCard(final String json) {
        final OverlayService service = instance;
        if (service == null || json == null || json.trim().isEmpty()) return false;
        new Handler(Looper.getMainLooper()).post(new Runnable() {
            @Override
            public void run() {
                service.expandAnalysisCard(json);
            }
        });
        return true;
    }

    /** Take the card down. A no-op when the service is not running. */
    public static void hideAnalysisCard() {
        final OverlayService service = instance;
        if (service == null) return;
        new Handler(Looper.getMainLooper()).post(new Runnable() {
            @Override
            public void run() {
                service.removeAnalysisCard();
            }
        });
    }

    /** Remove the floating card (leaving the bubble and the service alone). */
    private void removeAnalysisCard() {
        try {
            if (analysisCard != null && wm != null) {
                wm.removeView(analysisCard);
            }
        } catch (Exception ignored) {
        }
        analysisCard = null;
    }

    // ────────────────────────────────────────────────────────────────────────
    // TRADE EXECUTION CARD — what the broker just did, floating over every app
    // ────────────────────────────────────────────────────────────────────────

    /** How long the execution card stays up before it dismisses itself. */
    private static final long RESULT_CARD_MS = 9_000L;

    /** The currently floating execution card, if any. */
    private View resultCard;

    /**
     * Show the execution card on an ALREADY RUNNING service.
     *
     * Returns false when the service is not up, so the caller can start it
     * with the "result" extra instead of the card silently never appearing.
     */
    public static boolean showResultCard(final String json) {
        final OverlayService service = instance;
        if (service == null || json == null || json.trim().isEmpty()) return false;
        new Handler(Looper.getMainLooper()).post(new Runnable() {
            @Override
            public void run() {
                service.expandResultCard(json);
            }
        });
        return true;
    }

    /** Take the execution card down. A no-op when the service is not running. */
    public static void hideResultCard() {
        final OverlayService service = instance;
        if (service == null) return;
        new Handler(Looper.getMainLooper()).post(new Runnable() {
            @Override
            public void run() {
                service.removeResultCard();
            }
        });
    }

    /** Remove the execution card (leaving the bubble, service and analysis card alone). */
    private void removeResultCard() {
        try {
            if (resultCard != null && wm != null) {
                wm.removeView(resultCard);
            }
        } catch (Exception ignored) {
        }
        resultCard = null;
    }

    /**
     * Build and float the TRADE EXECUTION card.
     *
     * Payload: `{ ok, headline, detail }` — e.g.
     * `{ ok: true, headline: "Trade 1 CONFIRMED · BUY 0.01 BTCUSDm @ 80243.5" }`
     * or `{ ok: false, headline: "BTCUSDm NOT SENT", detail: "not enough free margin" }`.
     *
     * Green means the broker CONFIRMED a fill (retcode 10008/10009/10010 — the
     * web app only ever sends `ok: true` for those); red is a refusal in the
     * broker's own words. The native side only DRAWS the line the web app sends:
     * it never decides that a trade happened.
     */
    private void expandResultCard(final String json) {
        if (wm == null) {
            wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        }
        removeResultCard();

        String headline = "";
        String detail = "";
        boolean ok = true;
        try {
            JSONObject payload = new JSONObject(json);
            headline = payload.optString("headline", "").trim();
            detail = payload.optString("detail", "").trim();
            ok = payload.optBoolean("ok", true);
        } catch (Throwable t) {
            android.util.Log.e("EAMIGRATE", "result payload unreadable: " + t);
            return;
        }
        if (headline.isEmpty()) return;

        final int accent = ok ? Color.parseColor("#4ADE80") : Color.parseColor("#F87171");

        try {
            LinearLayout card = new LinearLayout(this);
            card.setOrientation(LinearLayout.VERTICAL);
            GradientDrawable cardBg = new GradientDrawable();
            cardBg.setCornerRadius(dp(20));
            cardBg.setColor(Color.parseColor("#F20A0A0C"));
            cardBg.setStroke(dp(1), ok
                    ? Color.parseColor("#594ADE80")
                    : Color.parseColor("#59F87171"));
            card.setBackground(cardBg);
            card.setClipToOutline(true);
            card.setPadding(dp(16), dp(14), dp(16), dp(16));

            // ── Small-caps title + ✕ ──
            LinearLayout titleRow = new LinearLayout(this);
            titleRow.setOrientation(LinearLayout.HORIZONTAL);
            titleRow.setGravity(Gravity.CENTER_VERTICAL);

            TextView title = new TextView(this);
            title.setText("TRADE EXECUTION");
            title.setTextSize(10f);
            title.setLetterSpacing(0.18f);
            title.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
            title.setTextColor(Color.parseColor("#73FFFFFF"));
            titleRow.addView(title);

            View titleSpacer = new View(this);
            titleSpacer.setLayoutParams(new LinearLayout.LayoutParams(0, 1, 1f));
            titleRow.addView(titleSpacer);

            final TextView close = new TextView(this);
            close.setText("✕");
            close.setTextSize(13f);
            close.setTextColor(Color.parseColor("#B3FFFFFF"));
            close.setGravity(Gravity.CENTER);
            GradientDrawable closeBg = new GradientDrawable();
            closeBg.setShape(GradientDrawable.OVAL);
            closeBg.setColor(Color.parseColor("#1AFFFFFF"));
            close.setBackground(closeBg);
            close.setLayoutParams(new LinearLayout.LayoutParams(dp(26), dp(26)));
            close.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    removeResultCard();
                }
            });
            titleRow.addView(close);
            card.addView(titleRow);

            // ── The line the trader needs: confirmed fill, or the refusal ──
            TextView line = new TextView(this);
            line.setText(headline);
            line.setTextSize(15f);
            line.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
            line.setTextColor(accent);
            line.setPadding(0, dp(8), 0, 0);
            card.addView(line);

            if (!detail.isEmpty()) {
                TextView note = new TextView(this);
                note.setText(detail);
                note.setTextSize(11f);
                note.setTextColor(Color.parseColor("#99FFFFFF"));
                note.setPadding(0, dp(4), 0, 0);
                card.addView(note);
            }

            TextView live = new TextView(this);
            live.setText(ok ? "confirmed by MT5" : "nothing was sent");
            live.setTextSize(11f);
            live.setTextColor(Color.parseColor("#66FFFFFF"));
            live.setPadding(0, dp(3), 0, 0);
            card.addView(live);

            final WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                    Math.max(dp(200), getResources().getDisplayMetrics().widthPixels - dp(32)),
                    WindowManager.LayoutParams.WRAP_CONTENT,
                    WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                    PixelFormat.TRANSLUCENT);
            params.gravity = Gravity.TOP | Gravity.START;
            params.x = dp(16);
            params.y = dp(140);

            wm.addView(card, params);
            resultCard = card;

            // A result is news, not a control surface: it takes itself down so
            // it never sits over MetaTrader covering the chart.
            final View mine = card;
            new Handler(Looper.getMainLooper()).postDelayed(new Runnable() {
                @Override
                public void run() {
                    if (resultCard == mine) removeResultCard();
                }
            }, RESULT_CARD_MS);
        } catch (Exception e) {
            android.util.Log.e("EAMIGRATE", "result card failed: " + e);
        }
    }

    /**
     * Build and float the AI TRADE ANALYSIS card.
     *
     * The shape mirrors the in-app card exactly: dark near-black surface, 20dp
     * radius, full width with margins, a status dot + "BUY · BTCUSDm" pill, a
     * small-caps "AI TRADE ANALYSIS" title, the big coloured headline, the
     * white Entry/SL/TP1/TP2 line, the gray "live data · connected terminal"
     * line, a rounded Execute button and a dismiss ✕.
     */
    private void expandAnalysisCard(final String json) {
        if (wm == null) {
            // The bubble may never have been shown, so the WindowManager is
            // resolved here rather than assuming show() ran first.
            wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        }
        removeAnalysisCard();

        String symbol = "";
        String direction = "";
        double entry = 0.0d;
        double sl = 0.0d;
        double tp1 = 0.0d;
        double tp2 = 0.0d;
        boolean buy = true;
        try {
            JSONObject signal = new JSONObject(json);
            symbol = signal.optString("symbol", "");
            direction = signal.optString("direction", "").toUpperCase();
            entry = signal.optDouble("entry", 0.0d);
            sl = signal.optDouble("stopLoss", 0.0d);
            tp1 = signal.optDouble("takeProfit1", 0.0d);
            tp2 = signal.optDouble("takeProfit2", 0.0d);
            buy = !"SELL".equals(direction);
        } catch (Throwable t) {
            android.util.Log.e("EAMIGRATE", "analysis payload unreadable: " + t);
            return;
        }
        if (symbol.isEmpty() || direction.isEmpty()) return;

        final int accent = buy ? Color.parseColor("#4ADE80") : Color.parseColor("#F87171");

        try {
            LinearLayout card = new LinearLayout(this);
            card.setOrientation(LinearLayout.VERTICAL);
            GradientDrawable cardBg = new GradientDrawable();
            cardBg.setCornerRadius(dp(20));
            cardBg.setColor(Color.parseColor("#F20A0A0C"));
            cardBg.setStroke(dp(1), Color.parseColor("#33FFFFFF"));
            card.setBackground(cardBg);
            card.setClipToOutline(true);
            card.setPadding(dp(16), dp(14), dp(16), dp(16));

            // ── Status dot + "BUY · BTCUSDm" + ✕ ──
            LinearLayout statusRow = new LinearLayout(this);
            statusRow.setOrientation(LinearLayout.HORIZONTAL);
            statusRow.setGravity(Gravity.CENTER_VERTICAL);

            View dot = new View(this);
            LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(9), dp(9));
            dotLp.setMargins(0, 0, dp(7), 0);
            dot.setLayoutParams(dotLp);
            GradientDrawable dotBg = new GradientDrawable();
            dotBg.setShape(GradientDrawable.OVAL);
            dotBg.setColor(accent);
            dot.setBackground(dotBg);
            statusRow.addView(dot);

            TextView pill = new TextView(this);
            pill.setText(direction + " · " + symbol);
            pill.setTextSize(12f);
            pill.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
            pill.setTextColor(accent);
            pill.setLetterSpacing(0.04f);
            statusRow.addView(pill);

            View spacer = new View(this);
            spacer.setLayoutParams(new LinearLayout.LayoutParams(0, 1, 1f));
            statusRow.addView(spacer);

            final TextView close = new TextView(this);
            close.setText("✕");
            close.setTextSize(13f);
            close.setTextColor(Color.parseColor("#B3FFFFFF"));
            close.setGravity(Gravity.CENTER);
            GradientDrawable closeBg = new GradientDrawable();
            closeBg.setShape(GradientDrawable.OVAL);
            closeBg.setColor(Color.parseColor("#1AFFFFFF"));
            close.setBackground(closeBg);
            close.setLayoutParams(new LinearLayout.LayoutParams(dp(26), dp(26)));
            close.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    removeAnalysisCard();
                }
            });
            statusRow.addView(close);
            card.addView(statusRow);

            // ── Small-caps title ──
            TextView title = new TextView(this);
            title.setText("AI TRADE ANALYSIS");
            title.setTextSize(10f);
            title.setLetterSpacing(0.18f);
            title.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
            title.setTextColor(Color.parseColor("#73FFFFFF"));
            title.setPadding(0, dp(12), 0, 0);
            card.addView(title);

            // ── Big coloured headline ──
            TextView headline = new TextView(this);
            headline.setText(symbol + " " + direction);
            headline.setTextSize(21f);
            headline.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
            headline.setTextColor(accent);
            headline.setPadding(0, dp(4), 0, 0);
            card.addView(headline);

            // ── Levels ──
            TextView levels = new TextView(this);
            levels.setText("Entry " + priceText(entry)
                    + " · SL " + priceText(sl)
                    + " · TP1 " + priceText(tp1)
                    + " · TP2 " + priceText(tp2));
            levels.setTextSize(13f);
            levels.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
            levels.setTextColor(Color.parseColor("#F2FFFFFF"));
            levels.setPadding(0, dp(6), 0, 0);
            card.addView(levels);

            // ── Live-data line ──
            TextView live = new TextView(this);
            live.setText("live data · connected terminal");
            live.setTextSize(11f);
            live.setTextColor(Color.parseColor("#66FFFFFF"));
            live.setPadding(0, dp(3), 0, 0);
            card.addView(live);

            // ── Execute ──
            final String payload = json;
            TextView execute = new TextView(this);
            execute.setText("EXECUTE " + direction + " " + symbol);
            execute.setTextSize(13f);
            execute.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
            execute.setTextColor(Color.parseColor("#FF0A0A0C"));
            execute.setGravity(Gravity.CENTER);
            GradientDrawable buttonBg = new GradientDrawable();
            buttonBg.setCornerRadius(dp(22));
            buttonBg.setColor(Color.parseColor("#F2FFFFFF"));
            execute.setBackground(buttonBg);
            LinearLayout.LayoutParams executeLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, dp(44));
            executeLp.setMargins(0, dp(14), 0, 0);
            execute.setLayoutParams(executeLp);
            execute.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    AnalysisActionListener listener = analysisActionListener;
                    // The card comes down first: the web app takes over the
                    // status from here, and a stale card over MetaTrader would
                    // read as "nothing happened".
                    removeAnalysisCard();
                    if (listener != null) {
                        listener.onExecute(payload);
                    }
                }
            });
            card.addView(execute);

            final WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                    Math.max(dp(200), getResources().getDisplayMetrics().widthPixels - dp(32)),
                    WindowManager.LayoutParams.WRAP_CONTENT,
                    WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                    PixelFormat.TRANSLUCENT);
            params.gravity = Gravity.TOP | Gravity.START;
            params.x = dp(16);
            params.y = dp(140);

            // Drag anywhere; the ✕ and Execute handle their own taps.
            final float[] origin = new float[2];
            final float[] last = new float[2];
            final boolean[] dragged = new boolean[1];
            card.setOnTouchListener(new View.OnTouchListener() {
                @Override
                public boolean onTouch(View v, MotionEvent event) {
                    switch (event.getActionMasked()) {
                        case MotionEvent.ACTION_DOWN:
                            origin[0] = event.getRawX();
                            origin[1] = event.getRawY();
                            last[0] = origin[0];
                            last[1] = origin[1];
                            dragged[0] = false;
                            return false; // let the child buttons see their taps
                        case MotionEvent.ACTION_MOVE: {
                            float dx = event.getRawX() - last[0];
                            float dy = event.getRawY() - last[1];
                            last[0] = event.getRawX();
                            last[1] = event.getRawY();
                            if (Math.hypot(event.getRawX() - origin[0], event.getRawY() - origin[1]) > dp(8)) {
                                dragged[0] = true;
                                params.x += (int) dx;
                                params.y += (int) dy;
                                try {
                                    wm.updateViewLayout(card, params);
                                } catch (Exception ignored) {
                                }
                            }
                            return dragged[0];
                        }
                        default:
                            return dragged[0];
                    }
                }
            });

            wm.addView(card, params);
            analysisCard = card;
        } catch (Throwable t) {
            android.util.Log.e("EAMIGRATE", "analysis card failed: " + t);
            analysisCard = null;
        }
    }

    /** Sensible decimal text for a broker price (mirrors the web formatter). */
    private static String priceText(double value) {
        if (value == 0.0d || Double.isNaN(value) || Double.isInfinite(value)) return "—";
        double abs = Math.abs(value);
        if (abs >= 1000.0d) return new java.text.DecimalFormat("#,##0.##").format(value);
        if (abs >= 1.0d) return String.format(java.util.Locale.US, "%.2f", value);
        if (abs >= 0.01d) return String.format(java.util.Locale.US, "%.4f", value);
        return String.format(java.util.Locale.US, "%.6f", value);
    }

    /** Fold the card away and bring the round bubble back. */
    private void collapseExpanded() {
        blinkHandler.removeCallbacks(blinkRunnable);
        try {
            if (expanded != null && wm != null) {
                wm.removeView(expanded);
            }
        } catch (Exception ignored) {
        }
        expanded = null;
        expandedLogList = null;
        expandedScroll = null;
        expandedStatusPill = null;
        expandedTerminalStatus = null;
        if (bubble != null) {
            bubble.setVisibility(View.VISIBLE);
        }
    }

    /**
     * Load the EA picture into any ImageView — base64 data URLs (the portal
     * stores images that way) are decoded directly; http(s) URLs stream.
     */
    private void loadBitmapInto(final ImageView target) {
        loadInto(target, false);
    }

    private void loadBitmap(final ImageView target) {
        loadInto(target, true);
    }

    /**
     * Decode off the main thread and ALWAYS hand the view something: the
     * bot's picture, or the app icon.
     *
     * The old version caught Exception only. A large picture ran the worker
     * out of memory, and OutOfMemoryError is an Error — it sailed past the
     * catch, killed the thread before anything was posted, and left a
     * permanently EMPTY circle: the bot image simply never appeared. Every
     * failure now ends in the fallback.
     */
    private void loadInto(final ImageView target, final boolean round) {
        final String source = imageUrl;
        new Thread(new Runnable() {
            @Override
            public void run() {
                Bitmap ready = null;
                try {
                    Bitmap raw = decodeImage(source);
                    if (raw != null) {
                        ready = round ? circular(raw) : raw;
                    }
                } catch (Throwable t) {
                    android.util.Log.e("EAMIGRATE", "bubble image failed: " + t);
                }
                final Bitmap result = ready;
                new Handler(Looper.getMainLooper()).post(new Runnable() {
                    @Override
                    public void run() {
                        if (result != null) {
                            target.setImageBitmap(result);
                        } else {
                            target.setImageResource(R.drawable.ic_launcher);
                        }
                    }
                });
            }
        }).start();
    }

    /**
     * Decode the EA image from any form the web app can send:
     *   • "data:image/png;base64,AAAA…" → the base64 payload is decoded here,
     *   • "https://…" → streamed over the network,
     *   • "/logo.png" → a SITE-RELATIVE path. The browser resolves it against
     *     the origin, this class could not, and the app's own default bot
     *     picture is exactly that — so the bubble quietly showed the app icon
     *     instead of the robot. Resolved against the platform host.
     *
     * Bitmap dimensions are sampled down to at most MAX_DIMENSION: a
     * full-resolution decode of a modern phone photo is tens of megabytes.
     *
     * Returns null instead of throwing for anything unreadable — including
     * OutOfMemoryError — so the caller always reaches its fallback.
     */
    private static Bitmap decodeImage(String src) {
        if (src == null || src.isEmpty()) return null;
        try {
            String source = resolveSource(src);
            if (source == null) return null;
            byte[] bytes;
            if (source.startsWith("data:image")) {
                int comma = source.indexOf(',');
                String payload = comma >= 0 ? source.substring(comma + 1) : source;
                bytes = Base64.decode(payload, Base64.DEFAULT);
            } else {
                HttpURLConnection connection = (HttpURLConnection) new URL(source).openConnection();
                connection.setConnectTimeout(8000);
                connection.setReadTimeout(8000);
                connection.setInstanceFollowRedirects(true);
                InputStream in = connection.getInputStream();
                bytes = readAll(in);
                in.close();
            }
            return decodeSampled(bytes);
        } catch (Throwable t) {
            android.util.Log.e("EAMIGRATE", "image decode failed: " + t);
            return null;
        }
    }

    /** Turn a web reference into something this class can fetch, or null. */
    private static String resolveSource(String src) {
        String value = src.trim();
        if (value.startsWith("data:image")) return value;
        if (value.startsWith("http://") || value.startsWith("https://")) return value;
        // A blob: URL lives inside the WebView's own storage and cannot be
        // opened from here — the web app converts those to a data URL first.
        if (value.startsWith("blob:")) return null;
        if (value.startsWith("/")) return SITE_ORIGIN + value;
        return null;
    }

    private static byte[] readAll(InputStream in) throws java.io.IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int read;
        while ((read = in.read(chunk)) != -1) {
            out.write(chunk, 0, read);
        }
        return out.toByteArray();
    }

    /** Decode, downsampled so a huge picture never exhausts the heap. */
    private static Bitmap decodeSampled(byte[] bytes) {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);

        int sample = 1;
        int largest = Math.max(bounds.outWidth, bounds.outHeight);
        while (largest > 0 && largest / sample > MAX_DIMENSION) {
            sample *= 2;
        }

        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inSampleSize = sample;
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
    }

    private static Bitmap circular(Bitmap src) {
        if (src == null) {
            return null;
        }
        int size = Math.min(src.getWidth(), src.getHeight());
        Bitmap out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(out);
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        paint.setShader(new BitmapShader(src, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP));
        canvas.drawCircle(size / 2f, size / 2f, size / 2f, paint);
        return out;
    }

    @Override
    public void onDestroy() {
        blinkHandler.removeCallbacks(blinkRunnable);
        try {
            if (analysisCard != null && wm != null) {
                wm.removeView(analysisCard);
            }
            if (expanded != null && wm != null) {
                wm.removeView(expanded);
            }
            if (bubble != null) {
                wm.removeView(bubble);
            }
        } catch (Exception ignored) {
            // window already gone — nothing to clean up
        }
        analysisCard = null;
        expanded = null;
        expandedLogList = null;
        expandedScroll = null;
        expandedStatusPill = null;
        expandedTerminalStatus = null;
        bubble = null;
        instance = null;
        super.onDestroy();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
