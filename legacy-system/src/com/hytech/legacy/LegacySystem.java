package com.hytech.legacy;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 存量老通信系统模拟器（Java / 纯 JDK17，无任何第三方依赖）
 * =====================================================================
 * 代表运行了 20 年的老通信系统（IM/信令），协议为自定义 LEGACY-PROTO/2.0。
 * 按平台“四步走”演进路线（保留 KEEP），老系统职责不变、零改造，
 * 仅通过两条通道与 AI Platform 交互：
 *
 *   1. 上行（本类 LegacyPump 线程）：定时把存量协议报文 POST 到平台 /api/legacy/send，
 *      由平台防腐层（ACL）翻译为平台标准事件，并透明调用 AI 能力。
 *      —— 证明“存量业务不可中断、平滑演进”的接入方式。
 *
 *   2. 下行（平台轮询）：暴露 GET /status，供平台防腐层监控老系统健康，
 *      在四步走注册表中呈现"保留 KEEP · running"状态。
 *
 * 编译运行（无需 Maven/Gradle）：
 *   ./build.sh   # javac -d build
 *   ./run.sh     # java -cp build com.hytech.legacy.LegacySystem
 * 环境变量：
 *   PORT=8900  AI_PLATFORM_URL=http://localhost:8700  PUMP_INTERVAL_SEC=15
 */
public class LegacySystem {

    public static final String PROTOCOL_VERSION = "LEGACY-PROTO/2.0";
    private static final Instant STARTED_AT = Instant.now();
    private static final AtomicLong IM_COUNTER = new AtomicLong();
    private static final List<String> RECENT_MESSAGES = new ArrayList<>();
    private static final Map<String, String> SESSIONS = new ConcurrentHashMap<>();

    private static final int PORT = Integer.parseInt(System.getenv().getOrDefault("PORT", "8900"));
    private static final String PLATFORM_URL = System.getenv().getOrDefault("AI_PLATFORM_URL", "http://localhost:8700");
    private static final int PUMP_INTERVAL_SEC = Integer.parseInt(System.getenv().getOrDefault("PUMP_INTERVAL_SEC", "15"));

    public static void main(String[] args) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress(PORT), 0);
        server.setExecutor(Executors.newFixedThreadPool(8));

        server.createContext("/status", LegacySystem::handleStatus);
        server.createContext("/health", LegacySystem::handleStatus);
        server.createContext("/im/send", LegacySystem::handleImSend);

        server.start();
        System.out.println("[legacy-java] 存量老通信系统已启动 :" + PORT
                + " 协议 " + PROTOCOL_VERSION
                + " · 平台地址 " + PLATFORM_URL
                + " · 上行泵间隔 " + PUMP_INTERVAL_SEC + "s");

        // 上行流量泵：存量协议 → 平台防腐层（零改造接入 AI 能力）
        ScheduledExecutorService pump = Executors.newSingleThreadScheduledExecutor();
        pump.scheduleAtFixedRate(LegacySystem::pumpToPlatform, 3, PUMP_INTERVAL_SEC, TimeUnit.SECONDS);
    }

    // ---------------- 老系统自有接口 ----------------

    private static void handleStatus(HttpExchange ex) throws IOException {
        String body = String.format(
                "{\"service\":\"legacy-comm\",\"protocol\":\"%s\",\"status\":\"running\","
                        + "\"uptime_sec\":%d,\"im_total\":%d,\"active_sessions\":%d,"
                        + "\"strategy\":\"KEEP\",\"note\":\"20年老通信系统，经平台防腐层接入AI能力\"}",
                PROTOCOL_VERSION, Duration.between(STARTED_AT, Instant.now()).getSeconds(),
                IM_COUNTER.get(), SESSIONS.size());
        respond(ex, 200, body);
    }

    private static void handleImSend(HttpExchange ex) throws IOException {
        String req = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
        long seq = IM_COUNTER.incrementAndGet();
        synchronized (RECENT_MESSAGES) {
            RECENT_MESSAGES.add(seq + ":" + req);
            if (RECENT_MESSAGES.size() > 20) RECENT_MESSAGES.remove(0);
        }
        String body = String.format(
                "{\"ok\":true,\"protocol\":\"%s\",\"seq\":%d,\"ack\":\"QUEUED\"}", PROTOCOL_VERSION, seq);
        respond(ex, 200, body);
    }

    private static void respond(HttpExchange ex, int code, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.sendResponseHeaders(code, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        }
    }

    // ---------------- 上行泵：存量报文 → AI Platform 防腐层 ----------------

    private static final String[] IM_BODIES = {
            "老系统用户 138****0001: 麻烦帮我查一下最近的账单明细",
            "老系统用户 139****0002: 为什么这笔转账被风控拦截了？",
            "老系统用户 137****0003: 我的理财到期了，收益什么时候到账？",
            "老系统用户 136****0004: 帮忙看看积分商城的订单状态",
    };

    private static String serviceToken = "";

    private static void pumpToPlatform() {
        try {
            if (serviceToken.isEmpty()) serviceToken = login();

            String body = IM_BODIES[(int) (IM_COUNTER.get() % IM_BODIES.length)];
            String payload = String.format(
                    "{\"type\":\"LEGACY_TEXT_MSG\",\"tenantId\":\"t-fintech\",\"model\":\"hytech-lite\","
                            + "\"payload\":{\"from\":\"legacy-user\",\"body\":\"%s\"}}", body);

            HttpRequest req = HttpRequest.newBuilder()
                    .uri(URI.create(PLATFORM_URL + "/api/legacy/send"))
                    .timeout(Duration.ofSeconds(10))
                    .header("Content-Type", "application/json")
                    .header("Authorization", "Bearer " + serviceToken)
                    .POST(HttpRequest.BodyPublishers.ofString(payload, StandardCharsets.UTF_8))
                    .build();

            HttpResponse<String> resp = HttpClient.newBuilder()
                    .connectTimeout(Duration.ofSeconds(3))
                    .build().send(req, HttpResponse.BodyHandlers.ofString());

            String ai = extractAiSummary(resp.body());
            System.out.println("[legacy-java] 存量报文已送达平台防腐层 → HTTP " + resp.statusCode()
                    + (ai.isEmpty() ? "" : " | AI 应答: " + ai));
        } catch (Exception e) {
            System.out.println("[legacy-java] 平台暂不可达（平台重启后自动恢复）: " + e.getMessage());
        }
    }

    /** 服务账号登录平台（老系统以受控身份接入，全部动作进入平台审计） */
    private static String login() throws Exception {
        String body = "{\"username\":\"dev\",\"password\":\"dev123\"}";
        HttpRequest req = HttpRequest.newBuilder()
                .uri(URI.create(PLATFORM_URL + "/api/auth/login"))
                .timeout(Duration.ofSeconds(5))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8))
                .build();
        HttpResponse<String> resp = HttpClient.newHttpClient().send(req, HttpResponse.BodyHandlers.ofString());
        String json = resp.body();
        int i = json.indexOf("\"token\":\"");
        if (i < 0) throw new IOException("login failed: " + json);
        String token = json.substring(i + 9, json.indexOf('"', i + 9));
        System.out.println("[legacy-java] 服务账号 dev 登录平台成功（Bearer 票据已获取）");
        return token;
    }

    private static String extractAiSummary(String body) {
        try {
            int i = body.indexOf("\"content\"");
            if (i < 0) return "";
            String tail = body.substring(i + 10);
            int end = tail.indexOf("\\n");
            String first = (end > 0 ? tail.substring(0, end) : tail.substring(0, Math.min(tail.length(), 40)));
            return first.replace("\"", "").trim();
        } catch (Exception e) {
            return "";
        }
    }
}
