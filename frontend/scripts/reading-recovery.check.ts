/**
 * 读数失败恢复 · 纯领域不变量自检（零依赖，Node 22 类型剥离直接运行）：
 *   node --experimental-strip-types scripts/reading-recovery.check.ts
 *
 * 覆盖电梯口 R17（40 kPa）弱网恢复叙事的核心规则：
 * 已落单只认原编号不重复登记 / 待投递保留原始点位读数 / 并发与重放收敛 /
 * 刷新后编号一致 / 日报→读数→现场凭据链。
 */
import assert from 'node:assert/strict'
import {
  classifyTodo,
  findLedgerMatch,
  countRegistration,
  buildR17QueueItem,
  buildR18QueueItem,
  buildR17LedgerRow,
  buildReadingRow,
  snapshotFromPayload,
  snapshotToPayload,
  nextRNumber,
  traceReading,
  readingFingerprint,
  R17_SCENARIO,
  R18_SCENARIO,
  type LedgerRowLike,
} from '../src/domain/reading-recovery.ts'

let passed = 0
function check(name: string, fn: () => void): void {
  fn()
  passed++
  console.log(`PASS  ${name}`)
}

// ── 1. R17：台账已落单 + 原待办未清理（确认迟到）──
const r17Item = buildR17QueueItem()
const r17Ledger: LedgerRowLike = buildR17LedgerRow(101)
const rowsWithR17: LedgerRowLike[] = [r17Ledger]

check('R17 与 40 kPa 场景夹具数据正确', () => {
  assert.equal(R17_SCENARIO.regNo, 'R17')
  assert.equal(R17_SCENARIO.value, '40')
  assert.equal(r17Item.payload['当前读数'], '40')
  assert.equal(r17Item.payload['计量单位'], 'kPa')
})

check('R17 对账为已落单，重试不会再次登记', () => {
  const c = classifyTodo(r17Item, rowsWithR17)
  assert.equal(c.syncClass, 'settled')
  assert.equal(c.plan, 'adopt')
  assert.equal(c.willRegister, false)
  assert.equal(c.registrationNo, 'R17')
  assert.equal(c.match?.matchedBy, 'todo-id')
  assert.equal(Number(c.match?.row.id), 101)
  assert.ok(c.preview.includes('不会再次登记'))
})

check('R17 台账只占一个有效登记号', () => {
  assert.equal(countRegistration(rowsWithR17, 'R17'), 1)
})

// ── 2. R18：尚未落入台账，保留原始点位与读数 ──
const r18Item = buildR18QueueItem()

check('R18 对账为待投递，补传将首次登记', () => {
  const c = classifyTodo(r18Item, [])
  assert.equal(c.syncClass, 'pending')
  assert.equal(c.plan, 'insert')
  assert.equal(c.willRegister, true)
  assert.equal(c.registrationNo, 'R18')
  assert.ok(c.preview.includes('ELV-PR-018'))
  assert.ok(c.preview.includes('36'))
  assert.ok(c.preview.includes(R18_SCENARIO.collectedAt))
})

check('R18 落盘行使用原始采集时间而非当前时间，并盖上原待办 id', () => {
  const view = classifyTodo(r18Item, [])
  const snapshot = r18Item.recovery!.snapshot
  const row = buildReadingRow(
    { id: r18Item.id, registrationNo: view.registrationNo, snapshot, evidence: r18Item.recovery!.evidence, item: r18Item },
    102,
    1_700_000_000_000,
  )
  assert.equal(row['抄表时间'], R18_SCENARIO.collectedAt)
  assert.equal(row['当前读数'], '36')
  assert.equal(row['登记编号'], 'R18')
  assert.equal(row.syncTodoId, 'reading-todo-R18')
  assert.equal(row.status, '已确认')

  // 落盘后再次对账（模拟手工 + 自动补传 / 刷新重进）→ 采纳，不再插入
  const after = [...rowsWithR17, row]
  const c2 = classifyTodo(r18Item, after)
  assert.equal(c2.syncClass, 'settled')
  assert.equal(c2.willRegister, false)
  assert.equal(countRegistration(after, 'R18'), 1)
})

// ── 3. 朴素外部播种：只有登记编号与 payload，没有 recovery 元数据 ──
const plainItem = {
  id: 'plain-r77', action: 'create' as const, moduleKey: 'reading',
  payload: {
    '抄表时间': '2026-12-08 07:00:00', '仪表编号': 'ELV-PR-077',
    '当前读数': '7', '计量单位': 'kPa', '登记编号': 'R77',
  },
  createdAt: 1_733_600_000_000, retryCount: 0,
}
const plainLedger: LedgerRowLike = {
  id: 103, status: '已确认', pending: false, abnormal: false,
  '抄表时间': '2026-12-08 07:00:00', '仪表编号': 'ELV-PR-077',
  '当前读数': '7', '计量单位': 'kPa', '登记编号': 'R77',
}

check('无 recovery 的朴素条目按登记编号认出已落单', () => {
  const c = classifyTodo(plainItem, [plainLedger])
  assert.equal(c.syncClass, 'settled')
  assert.equal(c.match?.matchedBy, 'registration-no')
  assert.equal(c.registrationNo, 'R77')
})

// ── 4. 指纹兜底：编号链接都缺失时，同一读数仍能认出 ──
const fpItem = {
  id: 'fp-todo-1', action: 'create' as const, moduleKey: 'reading',
  payload: snapshotToPayload(snapshotFromPayload({
    '抄表时间': '2026-12-08 11:00:00', '仪表编号': 'M-FP-1', '当前读数': '40.0', '计量单位': 'kPa',
  })),
  createdAt: 1, retryCount: 0,
}
const fpLedger: LedgerRowLike = {
  id: 104, '抄表时间': '2026-12-08 11:00:00', '仪表编号': 'M-FP-1',
  '当前读数': '40', '计量单位': 'kPa', '登记编号': 'LEGACY-1',
}

check('读数指纹规范化后可匹配（40.0 ≈ 40）', () => {
  assert.equal(
    readingFingerprint({ meterCode: 'M-FP-1', collectedAt: '2026-12-08 11:00:00', value: '40.0', unit: 'kPa' }),
    readingFingerprint({ meterCode: 'M-FP-1', collectedAt: '2026-12-08 11:00:00', value: '40', unit: 'kPa' }),
  )
  const match = findLedgerMatch(fpItem, fpItem.recovery?.snapshot ?? snapshotFromPayload(fpItem.payload), [fpLedger])
  assert.ok(match)
  assert.equal(match?.matchedBy, 'fingerprint')
})

// ── 5. 编号序列 ──
check('nextRNumber 从已有 R17 推导 R18', () => {
  assert.equal(nextRNumber([{ id: 1, '登记编号': 'READ-1' }, { id: 2, '登记编号': 'R17' }]), 'R18')
})

// ── 6. 日报 → 读数 → 现场凭据 回查链 ──
const reportRow: LedgerRowLike = {
  id: 201, status: '已确认', pending: false, abnormal: false,
  '日报日期': '2026-12-08', '巡检区域': '电梯口片区', '异常项数': '0', '处理状态': '正常',
  '登记编号': 'REPO-20261208-ELEV', '负责人': '领班', '生效版本': 'v1.0',
  '附注': `日报引用 R17 40 kPa，凭据 ${R17_SCENARIO.credentialNo}`,
}

check('traceReading(R17) 追出现场凭据与关联日报', () => {
  const chain = traceReading('R17', rowsWithR17, [reportRow], [], [r17Item])
  assert.equal(chain.found, true)
  assert.equal(chain.registrationNo, 'R17')
  assert.ok(chain.credentialLines.some((l) => l.includes('CRED-R17-040')))
  assert.ok(chain.credentialLines.some((l) => l.includes('PHOTO-R17-017')))
  assert.ok(chain.reports.some((r) => String(r['登记编号']) === 'REPO-20261208-ELEV'))
})

check('按日报日期回查列出当日 R17 数值', () => {
  const chain = traceReading('2026-12-08', rowsWithR17, [reportRow])
  assert.equal(chain.date, '2026-12-08')
  assert.ok(chain.entries?.some((e) => e.registrationNo === 'R17'))
})

check('查无编号时如实 found=false', () => {
  assert.equal(traceReading('R-NOPE', rowsWithR17, []).found, false)
})

console.log(`\n${passed} 项读数恢复不变量全部通过`)
