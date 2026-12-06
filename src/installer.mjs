import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_VERSION } from './cli-args.mjs';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(SELF_DIR, '..');
export const COSPAN_LOCAL_BIN_PATH = path.join(PACKAGE_ROOT, 'bin', 'cospan-local.mjs');
export const SIDECAR_SERVER_PATH = path.join(PACKAGE_ROOT, 'src', 'sidecar', 'server.mjs');

function shellQuote(p) {
  return `"${String(p).replaceAll('\\', '/').replaceAll('"', '\\"')}"`;
}

function writeCleanFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

export function renderOrchestrateSkill(binPath = COSPAN_LOCAL_BIN_PATH) {
  const cmd = `node ${shellQuote(binPath)}`;
  return `---
name: cospan-orchestrate
description: 本地化 Cospan 主对话自主编排协议。Antigravity 主对话（如 Neon）作为唯一对人沟通者与验收收尾官：简单任务直接做；复杂或编码重活由主对话自主分配给 Antigravity 原生子对话（invoke_subagent）或 Codex 对应模型档位（sol/astra/terra）静默写代码，主对话亲自看项目验收、有问题打回返工、满意后亲自用人话收尾。
---

# cospan-orchestrate — 主对话掌舵 + Codex 静默干活 + 原生子对话直连

你（**Antigravity 主对话**）是唯一对用户负责的总控与验收收尾官。**绝不死板硬套流程**：

## 1. 灵活分流（切忌过度编排）

- **简单问答 / 轻度修改**：主对话直接搞定，**不走**拆解、**不调用** Codex。
- **需要大块写代码 / 重构 / 深度审查 / 并行子任务**：充分利用用户的 **Codex Pro 充裕额度** 与 **Antigravity 原生子对话**，由你自主统筹分工。

## 2. 读取当前前端可用执行资源

在准备派活前，先读取前端实时配置（包含原生子对话档位、Codex 各细分模型档位与已启用的外部 Harness；已禁用的如 \`dsh\` 自动跳过）：

\`\`\`bash
${cmd} route --cwd "<项目目录>" --json
\`\`\`

你会看到两大执行池：
1. **\`native_subagents\`（Antigravity 原生子对话，直连 \`invoke_subagent\`，严禁走外部 \`agy\` CLI）**：
   - \`agy:self\` → 调用原生 \`invoke_subagent(TypeName="self", Model=<配置档位>, Workspace=<配置工作区>)\`
   - \`agy:research\` → 调用原生 \`invoke_subagent(TypeName="research", Model=<配置档位>)\`
   - \`agy:browser\` → 调用原生 \`invoke_subagent(TypeName="browser", Model=<配置档位>)\`
2. **\`harnesses.codex.profiles\`（Codex 细分模型档位，各有擅长）**：
   - 例如 \`codex:sol\`（日常核心编码、审查、排错）、\`codex:astra\`（复杂架构评审、高难算法推理）、\`codex:terra\`（页面交互与端到端实测），以及用户自定义档位。
   - **推荐使用一体化托管命令 \`run\`（等同 \`send --wait\`）派发**，通过 \`run_command\`（\`WaitMsBeforeAsync: 500\`）交由 Antigravity 后台异步托管，完成后自动唤醒并直接返回结果（**不要拆成独立的 \`send\` + \`wait\`**，Windows 下父 shell 退出会触发 Job Object 回收脱离的子进程导致秒崩）：
     \`\`\`bash
     ${cmd} run --to codex:<profile> --cwd "<项目目录>" [--readonly] [--task-type "<任务类型>"] \\
       [--plan <plan_id> --subtask <subtask_id>] [--title "<简短标题>"] \\
       --prompt-file "<subtask-prompt.txt>"
     \`\`\`
   - **并行多任务**：直接在同一步并行发起多条 \`run_command\`（均设 \`WaitMsBeforeAsync: 500\`）各自调用 \`${cmd} run ...\`，然后结束当前轮次等待系统自动唤醒（禁止轮询）。
   - **直接传 \`--cwd "<项目目录>"\`**：无需在 PowerShell 里拼接 \`cd ... ; node ...\`。
   - **不要覆盖** \`--model\`、\`--effort\`、\`--speed\`（除非用户临时指定），让前端为每个模型档位配好的真实思考强度与速度档位（如 \`sol\` 的 \`ultrafast\`、\`astra\` 的 \`fast\`）自动生效。

## 3. Codex「静默干活 + 主对话亲自验收与返工」闭环

当 \`codex.quietReport\` 开启（默认开启）时：
1. **派活阶段**：告诉 Codex 精确的文件边界、修改目标和需要跑的检查命令；Codex 会静默写代码并在结束时只返回 ≤5 行极简回执（状态 + 改动文件 + 验证结果），不输出冗长机器腔报告。
2. **托管等待**：\`${cmd} run ...\` 配合 \`run_command(WaitMsBeforeAsync: 500)\` 自动在后台跑完并唤醒主对话（同时实时同步进度到 Cospan Local 侧边栏任务看板，支持随时点「停止任务」）。
3. **主对话亲自验收与收尾（最关键！）**：
   - **绝不直接照搬 Codex 的回复给用户！**
   - 收到回执后，主对话亲自查看项目改动（读关键修改文件、看 \`git diff\`、必要时补充验证）。
   - **若发现 Bug、边界遗漏或代码风格不对**：主对话直接把具体修改点打回给 Codex 返工（同样使用 \`--wait\` + \`WaitMsBeforeAsync: 500\`）：
     \`\`\`bash
     ${cmd} continue --id <job_id> --wait --cwd "<项目目录>" --prompt "<具体要修的问题和位置>"
     \`\`\`
     （或按需改派其他更合适的 Codex 模型档位如 \`codex:astra\`）。
   - **若验收通过**：由主对话亲自做最后的小幅润色/收尾，并用自然、清晰、直接的人话向用户汇报最终结果。
`;
}

export function renderJobsSkill(binPath = COSPAN_LOCAL_BIN_PATH) {
  const cmd = `node ${shellQuote(binPath)}`;
  return `---
name: cospan-local-jobs
description: Internal job and profile lifecycle protocol for cospan-local background tasks in Antigravity.
user-invocable: false
---

# cospan-local-jobs (Antigravity Local Protocol)

- \`${cmd} route [--cwd "<dir>"] --json\` — read live \`native_subagents\` (\`invoke_subagent\` profiles) and \`harnesses.codex.profiles\` (\`sol\`, \`astra\`, \`terra\`, custom).
- \`${cmd} run --to codex:<profile> --cwd "<dir>" [--readonly] [--task-type "<label>"] --prompt-file "<path>"\` — **preferred on Windows**: runs & waits in-process (immune to Job Object termination). Invoke via \`run_command(WaitMsBeforeAsync: 500)\` and end turn.
- \`${cmd} continue --id <id> --wait --cwd "<dir>" --prompt "..."\` — send targeted rework instructions back to the same Codex session and wait in-process.
- \`${cmd} restart <id> --wait --cwd "<dir>"\` — rerun a failed/crashed job in-process.
- \`${cmd} plan create --goal "..." --subtasks-file <path> --cwd "<dir>" --json\` — optional plan card for multi-subtask runs.
- \`${cmd} observe <id> [--cwd "<dir>"] [--tail 50]\` / \`result <id> [--tail 50]\` / \`cancel <id>\` / \`status [id] [--tail 20]\` / \`clean --crashed [--cwd "<dir>"]\`.
`;
}

export function renderRulesMarkdown(binPath = COSPAN_LOCAL_BIN_PATH) {
  const cmd = `node ${shellQuote(binPath)}`;
  return `# Cospan Local Adaptive Orchestration & Silent-Worker Guideline

Antigravity (the main conversation, e.g., Neon) is the sole human-facing communicator, autonomous orchestrator, code reviewer, and finisher.

- **Never apply a rigid workflow to every turn.** Handle simple questions, casual chat, and tiny edits directly in the main conversation without invoking \`cospan-local\`.
- **Two unified delegation pools** (read live status via \`${cmd} route --json\`; skip any disabled harness such as \`dsh\` when disabled):
  1. **Antigravity Native Subagents (\`native_subagents\`: \`self\`, \`research\`, \`browser\`)**: Always invoke directly via Antigravity's built-in \`invoke_subagent\` tool using the user's configured \`model\` and \`workspace\` — **never** shell out to an external \`agy\` CLI.
  2. **Codex Multi-Model Profiles (\`codex:sol\`, \`codex:astra\`, \`codex:terra\`, or custom slots)**: Pick the specific enabled Codex model profile best matched to each subtask's nature and dispatch via \`${cmd} run --to codex:<profile> --cwd "<repo>" ...\` (with \`WaitMsBeforeAsync: 500\`) without overriding \`--model\`, \`--effort\`, or \`--speed\`. Prefer \`run\` / \`--wait\` over detached \`send\` + \`wait\` on Windows to avoid Job Object termination of child workers.
- **Silent-Worker + Main-Conversation Review Loop (Codex)**:
  - Treat Codex as a silent high-quota coding worker, NOT the final speaker. Never dump Codex's raw prose to the user.
  - After Codex finishes writing code, **inspect the actual repository changes yourself** (read modified files / \`git diff\` / verify).
  - If issues remain, send concrete delta fixes back to Codex via \`${cmd} continue --id <job_id> --wait --cwd "<repo>" --prompt "..."\` (or re-dispatch).
  - Once verified, perform any final polish yourself and present a clear, natural human summary to the user.
`;
}

export function renderSidecarManifest({ sidecarServerPath = SIDECAR_SERVER_PATH } = {}) {
  return {
    command: process.execPath,
    args: [sidecarServerPath],
    restart_policy: 'always',
    display_name: 'Cospan Local',
    description:
      '本地化 Cospan 控制面板：配置 Antigravity 原生子对话与 Codex 多模型细分档位（Sol/Astra/Terra）、静默干活模式及后台任务看板。',
    has_web_ui: true,
    agent_permissions: {
      allows_user_interactions: false,
    },
    ui_config: {
      display_name: 'Cospan Local',
      views: [
        {
          path: '/',
          entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
          title: 'Cospan Local',
        },
        {
          path: '/',
          entrypoint: 'SIDECAR_UI_ENTRYPOINT_SIDEBAR',
          title: 'Cospan Local',
        },
      ],
    },
  };
}

export function installForAgyHost({
  cospanBin = COSPAN_LOCAL_BIN_PATH,
  pluginsRoot = process.env.COSPAN_LOCAL_AGY_PLUGINS_DIR ||
    path.join(os.homedir(), '.gemini', 'config', 'plugins'),
} = {}) {
  const pluginDir = path.join(pluginsRoot, 'cospan-local');
  const skillsRoot = path.join(pluginDir, 'skills');
  fs.mkdirSync(skillsRoot, { recursive: true });

  writeCleanFile(
    path.join(skillsRoot, 'cospan-orchestrate', 'SKILL.md'),
    renderOrchestrateSkill(cospanBin)
  );
  writeCleanFile(
    path.join(skillsRoot, 'cospan-local-jobs', 'SKILL.md'),
    renderJobsSkill(cospanBin)
  );
  writeCleanFile(path.join(pluginDir, 'rules', 'AGENTS.md'), renderRulesMarkdown(cospanBin));

  const sidecarsRoot = path.join(pluginDir, 'sidecars');
  const sidecarPath = path.join(sidecarsRoot, 'cospan_local_board', 'sidecar.json');
  writeCleanFile(sidecarPath, JSON.stringify(renderSidecarManifest(), null, 2) + '\n');

  const srcIcon = path.join(PACKAGE_ROOT, 'assets', 'icon.svg');
  const hasIcon = fs.existsSync(srcIcon);
  if (hasIcon) {
    fs.mkdirSync(path.join(pluginDir, 'assets'), { recursive: true });
    fs.copyFileSync(srcIcon, path.join(pluginDir, 'assets', 'icon.svg'));
  }

  const manifest = {
    name: 'cospan-local',
    displayName: 'Cospan Local',
    version: PACKAGE_VERSION,
    description:
      '本地化 Cospan：Antigravity 主对话掌舵验收 + 原生子对话直连 + Codex 多模型细分档位（Sol/Astra/Terra）静默写代码。',
    ...(hasIcon ? { logo: 'assets/icon.svg' } : {}),
    suggestedPrompts: [
      '帮我拆解这个开发任务，适合写的交给 Codex 静默实现，你亲自看代码验收收尾',
      '让 codex:astra 深度检查核心算法设计，同时用原生 research 子对话梳理调用链',
      '查看当前 Cospan Local 里原生子对话和 Codex 各模型档位的实时配置',
    ],
  };

  writeCleanFile(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeCleanFile(
    path.join(pluginDir, 'README.md'),
    `# Cospan Local (Antigravity Plugin)\n\n` +
      `- Antigravity host orchestrates, reviews diffs, and communicates with the user\n` +
      `- Native Antigravity subagents (\`self\`, \`research\`, \`browser\`) via \`invoke_subagent\` (zero CLI detour)\n` +
      `- Multi-model Codex profiles (\`codex:sol\`, \`codex:astra\`, \`codex:terra\`, custom) with Silent-Worker mode\n`
  );

  return {
    host: 'agy',
    pluginDir,
    sidecar: sidecarPath,
    skills: ['cospan-orchestrate', 'cospan-local-jobs'],
  };
}
