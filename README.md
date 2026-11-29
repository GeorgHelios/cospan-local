# Cospan Local — 本地化多 Harness 自主编排插件

专为 **Antigravity 主对话 + 可调用外部 Harness（Codex / DeepSeek Harness）** 设计的本地化插件。

## 核心特点

1. **主对话自主编排，拒绝死板套流程**
   - 简单问题与轻量任务由 Antigravity 主对话直接完成，零额外开销。
   - 复杂或需要多模型协作的任务，由主对话自主决定如何拆解小任务、标注任务类型，以及哪些留在 Antigravity（直接做或用原生子代理）、哪些委派给 `codex` 或 `dsh`。
2. **模型、思考强度、速度档位严格按真实能力动态联动**
   - **Codex (`codex`)**：实时读取 `~/.codex/models_cache.json` 与 `~/.codex/auth.json`：
     - `gpt-6.2-sol`：思考强度 `low / medium / high / xhigh / max / ultra / inherit`，速度 `跟随默认 / Standard / Fast / Ultrafast`。
     - `gpt-6.2-astra`、`gpt-6.1-terra`：速度仅显示 `跟随默认 / Standard / Fast`（切换模型时自动将 `ultrafast` 校准为 `fast`）。
     - `gpt-6-luna`：思考强度自动收敛至 `max`（不含 `ultra`）。
     - 自动识别本机 Codex 登录方式（ChatGPT 订阅套餐额度 vs API 额度）。
   - **DeepSeek Harness (`dsh`)**：支持 `inherit / deepseek-flash / deepseek-v4-pro`，思考强度 `inherit / off / low / high / max`（`off` 即关闭深度思考提速）。
3. **简洁前端控制面板（Antigravity Sidecar）**
   - **Harness 配置**：可视化选择各 Harness 的模型、思考强度、速度档位、擅长场景参考与权限模式，修改实时持久化至 `~/.cospan-local/config.json`。
   - **任务看板**：实时查看后台委派记录、展开 Prompt/Reply 详情及一键停止运行中的任务。

## 常用命令

```bash
# 重新安装/同步到 Antigravity 插件目录
node bin/cospan-local.mjs install --host agy

# 查看当前各 Harness 实时配置（含模型/思考强度/速度）
node bin/cospan-local.mjs route

# 运行自动化测试
node tests/run.mjs
```
