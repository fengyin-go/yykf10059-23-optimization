# 巡检随手记

巡检员在厂区离线记录设备检查、隐患拍照和读数抄表，回到办公区后核对本机留存的巡检日志。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 巡检区域 | `area` | 巡检区域 | 区域编号、区域名称、所属厂区 |
| 巡检路线 | `route` | 巡检路线 | 路线名称、起始点位、终点点位 |
| 设备清册 | `equipment` | 设备 | 设备编号、设备名称、型号规格 |
| 签到记录 | `checkin` | 签到记录 | 签到时间、签到位点、巡检人员 |
| 读数抄表 | `reading` | 读数记录 | 抄表时间、仪表编号、当前读数 |
| 缺陷登记 | `defect` | 缺陷记录 | 发现时间、缺陷部位、严重等级 |
| 现场拍照 | `photo` | 照片索引 | 拍摄时间、拍摄对象、所在区域 |
| 温度记录 | `temp` | 温度记录 | 测量时间、测点位置、温度数值 |
| 振动检测 | `vibration` | 振动检测 | 检测时间、测点编号、振动值 |
| 润滑记录 | `lubrication` | 润滑记录 | 润滑时间、润滑点号、油脂型号 |
| 清洁记录 | `clean` | 清洁记录 | 清洁时间、清洁对象、清洁方式 |
| 备件核对 | `spare` | 备件核对 | 核对时间、备件编号、账面数量 |
| 工具借还 | `tool` | 工具借还 | 工具编号、借出时间、借出人员 |
| 随手笔记 | `note` | 随手笔记 | 记录时间、记录地点、简要描述 |
| 离线草稿 | `draft` | 离线草稿 | 草稿标题、创建时间、关联区域 |
| 日志复核 | `review` | 日志复核 | 记录编号、复核人员、复核意见 |
| 巡检日报 | `report` | 巡检日报 | 日报日期、巡检区域、异常项数 |
| 班次交接 | `handover` | 班次交接 | 交出人员、接班人员、未完成项 |
| 告警推送 | `alert` | 告警推送 | 告警级别、告警内容、涉及设备 |
| 巡检汇总 | `bundle` | 巡检汇总 | 汇总日期、覆盖区域、完成率 |

## 读数同步失败恢复（电梯口弱网 / R17 · 40 kPa）

`/sync` 离线同步中心针对读数抄表的「信号丢失—恢复」重复计数风险做了幂等恢复：

- **原待办是稳定锚点**：每条读数待办保留队列条目 id（`todoId`）、不可变的首次受理编号（如 `R17`）和原始快照（仪表编号 / 抄表时间 / 读数 / 单位），刷新、切后台、确认迟到都不覆盖原始点位与采集时间。
- **先对账再落盘**：手工补传与自动同步共用 `src/api/reading-recovery.ts` 的 `reconcileReadingTodo`，按「原待办链接 → 登记编号 → 读数指纹」三层核对 `reading` 台账；已落单只采纳既有编号并回写回执，未落盘才首次登记。同一待办的在途调用合并、台账写串行化，并发提交也只占一个有效登记号。
- **两类状态可见**：同步清单按台账实际内容把读数分为「已落单」（绿，显示台账有效编号与命中方式）和「待投递」（黄，保留原记录可在回执抽屉里更正后继续办）；重试前的预案明确写出「不会再次登记 / 将首次登记」，成功与否只以台账落盘为准，不因网络恢复显示成功。
- **登记回执档案**：回执写入 `sync-meta`（并镜像 localStorage），待办清理后夜班仍可按 `R17` 检索「已交账 / 待投递」与完整受理轨迹；队列本身在 IndexedDB `offline-queue` 与 localStorage 双份持久化。
- **日报 → 读数 → 现场凭据回查**：`traceReading` 沿日报引用 / 日期关联到有效读数，再取照片号、凭据编号、点位、采集人、定位；读数台账行新增「现场凭据」按钮、巡检日报行新增「回查读数」按钮，均跳到 `/sync?trace=<编号或日期>` 打开凭据链。
- **演练场景**：同步中心右上角「载入电梯口 R17 演练场景」一键构造 R17（40 kPa，台账已落单但确认迟到、原待办未清理）与 R18（36 kPa，仍待投递）及关联领班日报，可反复演练手工 / 自动补传。

核心纯规则在 `frontend/src/domain/reading-recovery.ts`（不依赖 Vue / IndexedDB），可运行零依赖自检：

```bash
cd frontend
npm run check:recovery
```

浏览器控制台还暴露了 `window.__readingRecovery`（`getReadingTodoViews` / `manualRetryReadingTodo` / `syncAllReadingTodos` / `traceReading` / `loadR17DrillScenario` 等），便于现场排障与自动化核验。

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `patrol-notes:entries` 这一项，或调用 `resetModule(模块)`。

## 工作台使用

移动入口 /desk/index.html。使用 HTTPS 或 localhost 首次在线打开。草稿存于 localStorage，确认的日志存于 IndexedDB。支持定位、离线重开及 JSON 导出，数据按设备及站点保留。
