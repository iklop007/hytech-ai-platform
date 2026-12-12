#!/usr/bin/env python3
"""
HyTech AI Platform — 异构算力推理 Worker（Python 版）
======================================================
纯 Python 标准库实现（零第三方依赖），每个 Worker 进程代表一台异构算力节点：
  GPU-A100 / GPU-L40S / CPU-X86
由 Node 模型网关经 HTTP 传输层调度（见 server/src/inference/workerRegistry.js）。

能力：
  GET  /health          健康检查（计算类型 / 容量 / 负载 / 调用统计）
  POST /v1/infer        模拟推理（基础延迟 + 负载排队延迟 + token 估算 + 确定性生成）
  POST /fault           故障注入（错误率 / 追加延迟，混沌演练用）
  POST /fault/clear     清除故障

运行（可多实例，模拟异构算力池）：
  python3 worker.py --compute gpu-a100  --port 8800
  python3 worker.py --compute gpu-l40s  --port 8801
"""
import argparse
import hashlib
import json
import random
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

COMPUTE_PROFILES = {
    # compute -> (基础延迟ms, 容量QPS, 单位成本$/s)
    'gpu-a100': (120, 400, 0.90),
    'gpu-l40s': (160, 300, 0.35),
    'cpu-x86':  (420, 150, 0.08),
}

TOPICS = ['要点梳理', '风险提示', '数据洞察', '行动建议', '指标解读']


def estimate_tokens(s: str) -> int:
    """中文约 1.6 字符/token"""
    return max(1, int(len(str(s)) / 1.6))


def generate_text(prompt: str, min_tokens: int) -> str:
    seed = int(hashlib.md5(prompt.encode()).hexdigest()[:8], 16)
    parts = []
    for i in range(max(1, min_tokens // 10)):
        t = TOPICS[(seed + i * 7) % len(TOPICS)]
        v = (seed >> (i % 16)) % 900 + 100
        parts.append(f"{i + 1}. {t}：基于输入上下文分析，得到置信度 {v / 10:.1f}% 的结论（Worker 样本序列 #{v}）。")
    return "\n".join(parts)


class WorkerState:
    """单个 Worker 实例的运行时状态"""

    def __init__(self, compute: str, name: str):
        assert compute in COMPUTE_PROFILES, f"未知计算类型 {compute}"
        self.name = name
        self.compute = compute
        self.base_latency, self.capacity_qps, self.cost_per_sec = COMPUTE_PROFILES[compute]
        self.started_at = time.time()
        self.calls = 0
        self.tokens = 0
        self.recent = []          # 近 1s 调用时间戳（负载估算）
        self.fault = {'error_rate': 0.0, 'latency_ms': 0}
        self.fault_versions = {}  # 按模型版本注入（灰度演练：仅 v2 故障）

    @property
    def load(self) -> float:
        self.recent = [t for t in self.recent if time.time() - t < 1.0]
        return len(self.recent) / self.capacity_qps

    def infer(self, model: str, version: str, prompt: str, max_tokens: int) -> dict:
        self.recent.append(time.time())
        self.calls += 1

        # 生效故障 = 全局注入 + 按版本注入
        fault = dict(self.fault)
        if version in self.fault_versions:
            fv = self.fault_versions[version]
            fault['error_rate'] = max(fault['error_rate'], fv['error_rate'])
            fault['latency_ms'] = max(fault['latency_ms'], fv['latency_ms'])

        # 基础延迟 × 负载系数（排队效应）+ 抖动 + 注入延迟
        load_factor = min(3.0, 0.2 + self.load * 2)
        latency = max(5, self.base_latency * load_factor
                      + random.uniform(-50, 50) + fault['latency_ms'])

        # 确定性失败注入（与 Node 侧演示故障对齐）
        h = int(hashlib.md5((prompt + str(self.calls)).encode()).hexdigest()[:8], 16)
        if fault['error_rate'] > 0 and h % 1000 < fault['error_rate'] * 1000:
            time.sleep(latency / 1000)
            raise RuntimeError(f"Worker[{self.name}] 推理失败（注入错误）")

        time.sleep(latency / 1000)

        prompt_tokens = estimate_tokens(prompt)
        completion_tokens = min(max_tokens, max(30, int(prompt_tokens * 0.6) + 20))
        self.tokens += prompt_tokens + completion_tokens
        return {
            'text': generate_text(prompt, completion_tokens),
            'prompt_tokens': prompt_tokens,
            'completion_tokens': completion_tokens,
            'latency_ms': int(latency),
            'provider': self.name,
            'compute': self.compute,
        }


class WorkerHandler(BaseHTTPRequestHandler):
    state: WorkerState = None  # 由 serve() 注入

    def _json(self, code: int, obj: dict):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self) -> dict:
        n = int(self.headers.get('Content-Length', 0))
        if n <= 0:
            return {}
        return json.loads(self.rfile.read(n).decode())

    def do_GET(self):
        path = urlparse(self.path).path
        s = self.state
        if path == '/health':
            self._json(200, {
                'status': 'UP', 'name': s.name, 'compute': s.compute,
                'capacity_qps': s.capacity_qps, 'cost_per_sec': s.cost_per_sec,
                'load': round(s.load, 3), 'calls': s.calls, 'tokens': s.tokens,
                'uptime_sec': int(time.time() - s.started_at),
                'fault': s.fault,
            })
        else:
            self._json(404, {'error': 'not found'})

    def do_POST(self):
        path = urlparse(self.path).path
        s = self.state
        try:
            if path == '/v1/infer':
                req = self._read_body()
                out = s.infer(req.get('model', 'unknown'), req.get('version', 'v1'),
                              req.get('prompt', ''), int(req.get('max_tokens', 128)))
                self._json(200, out)
            elif path == '/fault':
                req = self._read_body()
                if req.get('version'):
                    s.fault_versions[req['version']] = {
                        'error_rate': float(req.get('error_rate', 0)),
                        'latency_ms': float(req.get('latency_ms', 0)),
                    }
                    self._json(200, {'ok': True, 'fault_versions': s.fault_versions})
                else:
                    s.fault = {'error_rate': float(req.get('error_rate', 0)), 'latency_ms': float(req.get('latency_ms', 0))}
                    self._json(200, {'ok': True, 'fault': s.fault})
            elif path == '/fault/clear':
                s.fault = {'error_rate': 0.0, 'latency_ms': 0}
                s.fault_versions = {}
                self._json(200, {'ok': True})
            else:
                self._json(404, {'error': 'not found'})
        except RuntimeError as e:
            self._json(500, {'error': str(e)})
        except Exception as e:  # noqa: BLE001
            self._json(400, {'error': f'bad request: {e}'})

    def log_message(self, *args):  # 静默访问日志，保持演示输出干净
        pass


def serve(compute: str, name: str, port: int):
    state = WorkerState(compute, name)
    WorkerHandler.state = state
    server = ThreadingHTTPServer(('0.0.0.0', port), WorkerHandler)
    print(f"[python-worker] {name} compute={compute} listening :{port} "
          f"(base_latency={state.base_latency}ms, capacity={state.capacity_qps}qps)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--compute', default='gpu-l40s', choices=list(COMPUTE_PROFILES))
    ap.add_argument('--name', default=None)
    ap.add_argument('--port', type=int, default=8800)
    args = ap.parse_args()
    serve(args.compute, args.name or f"{args.compute}-py-{args.port}", args.port)
