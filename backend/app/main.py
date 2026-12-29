import asyncio
import os
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException

from app import bootstrap, database
from app.routers import (
    admin,
    auth,
    backup,
    bundles,
    calendar,
    categories,
    currencies,
    dashboard,
    icons,
    integrations,
    logs,
    notifications,
    payment_methods,
    reports,
    setup,
    subscriptions,
    system,
    sync,
    users,
)
from app.services import scheduler
from app.routers.system import APP_VERSION


@asynccontextmanager
async def lifespan(app: FastAPI):
    bootstrap.auto_configure()
    # 若磁盘上已有数据库配置，则尝试初始化；否则进入安装向导模式。
    # 宿主机/容器异常重启时，app 常比 MySQL 先起来——这里做多次重试，
    # 避免因 MySQL 尚未就绪而一次性失败、掉进「需要重新配置数据库」的状态。
    if bootstrap.config_exists():
        attempts = 10
        for i in range(1, attempts + 1):
            if database.connect_from_saved_config(force=True):
                print("[startup] 数据库已连接，系统就绪。")
                break
            print(f"[startup] 数据库暂不可用，重试 {i}/{attempts} …")
            if i < attempts:
                await asyncio.sleep(3)
        else:
            # 仍未连上：不阻塞启动，后续请求到达时会自动重连（database.get_db 自愈）
            print("[startup] 数据库多次重试仍不可用，转为按需自动重连（无需重走安装向导）。")
    else:
        print("[startup] 未检测到数据库配置，进入安装向导模式。")
    yield
    scheduler.shutdown_scheduler()


app = FastAPI(title="订阅保号通知系统 API", version=APP_VERSION, lifespan=lifespan)


@app.exception_handler(Exception)
async def _unhandled(request: Request, exc: Exception):
    """未处理异常也以 JSON detail 返回（debug19）。

    默认的 500 是纯文本，前端取不到 detail，只能显示笼统的兜底文案，把真实原因掩盖掉。
    """
    print(f"[error] {request.method} {request.url.path}: {type(exc).__name__}")
    return JSONResponse(status_code=500, content={"detail": "服务器内部错误，请查看服务运行状态后重试"})

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

for r in (
    setup.router,
    auth.router,
    users.router,
    categories.router,
    payment_methods.router,
    currencies.router,
    subscriptions.router,
    bundles.router,
    dashboard.router,
    reports.router,
    notifications.router,
    icons.router,
    admin.router,
    logs.router,
    system.router,
    backup.router,
    calendar.router,
    integrations.router,
    sync.router,
):
    app.include_router(r)


@app.get("/api/health")
def health():
    return {"status": "ok", "configured": database.is_configured(), "version": APP_VERSION, "sync_protocol": 1}


# 静态资源（上传的图标）
class IconStaticFiles(StaticFiles):
    async def get_response(self, path, scope):
        try:
            response = await super().get_response(path, scope)
        except StarletteHTTPException as exc:
            response = JSONResponse({"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers)
        response.headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response


os.makedirs(os.path.join("data", "icons"), exist_ok=True)
app.mount("/static/icons", IconStaticFiles(directory=os.path.join("data", "icons")), name="icons")

# 前端构建产物（若存在则托管，实现单服务部署 + SPA history 路由兜底）
class AssetStaticFiles(StaticFiles):
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        if 200 <= response.status_code < 300 or response.status_code == 304:
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return response


_frontend_dist = os.path.join("frontend_dist")
if os.path.isdir(_frontend_dist):
    dist_root = os.path.realpath(_frontend_dist)
    _spa = StaticFiles(directory=dist_root)
    _assets = os.path.join(_frontend_dist, "assets")
    if os.path.isdir(_assets):
        app.mount("/assets", AssetStaticFiles(directory=_assets), name="assets")

    @app.get("/{full_path:path}")
    async def spa_fallback(full_path: str, request: Request):
        if full_path.startswith("api/"):
            raise HTTPException(404, "API endpoint not found")
        candidate = os.path.realpath(os.path.join(dist_root, full_path))
        try:
            contained = os.path.commonpath([dist_root, candidate]) == dist_root
        except ValueError:  # Windows paths on different drives have no common root.
            contained = False
        path = full_path if contained and os.path.isfile(candidate) else "index.html"
        # 让 StaticFiles 处理 ETag / 304，未改动的外壳只需重新验证。
        response = await _spa.get_response(path, request.scope)
        response.headers["Cache-Control"] = "no-cache"
        return response
