<template>
  <section class="page sync-page" data-testid="sync-page">
    <header class="page-head">
      <div>
        <h2>离线同步中心</h2>
        <p class="page-desc">
          读数失败恢复：队列按「已落单 / 待投递」对账，凭登记回执辨清 R17 是否已经交账；补传只认原待办的有效编号，绝不重复计数。
        </p>
      </div>
      <button
        class="btn scenario-btn"
        data-testid="load-r17-scenario"
        type="button"
        :disabled="scenarioLoading"
        @click="onLoadScenario"
      >
        {{ scenarioLoading ? '正在载入…' : '载入电梯口 R17 演练场景' }}
      </button>
    </header>

    <!-- 全局反馈 -->
    <div v-if="notice" class="sync-notice" :class="notice.type" data-testid="sync-notice" role="status">
      {{ notice.text }}
      <button class="notice-close" type="button" aria-label="关闭提示" @click="notice = null">×</button>
    </div>

    <!-- 网络状态 -->
    <div class="network-status" :class="networkClass">
      <div class="status-dot"></div>
      <div class="status-info">
        <strong>{{ statusText }}</strong>
        <span>{{ statusDetail }}（是否成功以台账实际落盘为准，不只看网络）</span>
      </div>
      <button class="btn primary" :class="isOnline ? 'primary' : ''" data-testid="sync-now" @click="syncNow" :disabled="syncing">
        {{ syncing ? '同步中…' : '立即同步（自动核对）' }}
      </button>
    </div>

    <!-- 恢复概览 -->
    <div class="recovery-stats" data-testid="recovery-stats">
      <article class="recovery-card pending" data-testid="stat-pending">
        <span class="recovery-label">仍等待投递</span>
        <strong class="recovery-value">{{ pendingViews.length }}</strong>
        <small>台账中尚无此笔，保留原点位与读数</small>
      </article>
      <article class="recovery-card settled" data-testid="stat-settled">
        <span class="recovery-label">已落单</span>
        <strong class="recovery-value">{{ settledViews.length }}</strong>
        <small>台账已有有效编号，重试不会再登记</small>
      </article>
      <article class="recovery-card receipts" data-testid="stat-receipts">
        <span class="recovery-label">登记回执</span>
        <strong class="recovery-value">{{ receipts.length }}</strong>
        <small>待办清理后仍可按编号查账</small>
      </article>
      <article class="recovery-card queue" data-testid="stat-queue">
        <span class="recovery-label">队列条目</span>
        <strong class="recovery-value">{{ queue.length }}</strong>
        <small>刷新后原待办与首次编号仍在</small>
      </article>
    </div>

    <!-- 同步清单：读数两类 -->
    <div class="section-head">
      <h3>同步清单 · 读数恢复</h3>
      <div class="class-tabs" role="tablist" aria-label="按同步状态筛选">
        <button
          v-for="tab in classTabs"
          :key="tab.value"
          class="class-tab"
          :class="{ active: classFilter === tab.value }"
          :data-testid="`class-filter-${tab.value}`"
          type="button"
          @click="classFilter = tab.value"
        >
          {{ tab.label }}（{{ tab.count }}）
        </button>
      </div>
    </div>

    <div class="table-scroll">
      <table class="data-table recovery-table">
        <thead>
          <tr>
            <th>同步分类</th>
            <th>读数 / 点位 / 采集时间</th>
            <th>首次受理编号</th>
            <th>重试</th>
            <th>台账核对</th>
            <th>办理</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="view in filteredViews"
            :key="view.id"
            class="recovery-row"
            :data-testid="`queue-item-${view.id}`"
            :data-sync-class="view.syncClass"
          >
            <td>
              <span class="class-badge" :class="view.syncClass" :data-testid="`class-badge-${view.id}`">
                {{ view.syncClass === 'settled' ? '已落单' : '待投递' }}
              </span>
              <div v-if="view.lastError" class="row-error" :title="view.lastError">{{ view.lastError }}</div>
            </td>
            <td>
              <div class="reading-main">
                <strong class="reading-value">
                  {{ view.snapshot.value || '—' }}<span v-if="view.snapshot.unit" class="reading-unit">{{ view.snapshot.unit }}</span>
                </strong>
                <div class="reading-meta" data-testid="row-meter">仪表 {{ view.snapshot.meterCode || '—' }}</div>
                <div class="reading-meta" data-testid="row-collected-at">采集 {{ view.snapshot.collectedAt || '—' }}</div>
                <div v-if="view.evidence?.location" class="reading-meta evidence-loc">现场 {{ view.evidence.location }}</div>
              </div>
            </td>
            <td>
              <button class="link reg-no" type="button" :data-testid="`receipt-open-${view.id}`" @click="openDrawer(view)">
                {{ view.meta.registrationNo }}
              </button>
              <div class="row-sub">首次受理 · {{ formatTime(view.meta.firstAcceptedAt) }}</div>
            </td>
            <td>{{ view.retryCount }}</td>
            <td>
              <template v-if="view.syncClass === 'settled' && view.match">
                <span class="ledger-no" :data-testid="`ledger-no-${view.id}`">{{ view.match.registrationNo }}</span>
                <div class="row-sub">{{ matchLabel(view.match.matchedBy) }} · 台账行 #{{ view.match.rowId }}</div>
                <div v-if="view.match.duplicateCount > 1" class="dup-warn" data-testid="dup-warning-row">
                  同笔 {{ view.match.duplicateCount }} 行，只认 {{ view.match.registrationNo }}
                </div>
              </template>
              <span v-else class="pending-text">台账中尚无记录</span>
            </td>
            <td class="row-actions">
              <button class="btn small" type="button" :data-testid="`receipt-detail-${view.id}`" @click="openDrawer(view)">查看回执</button>
              <button
                class="btn small primary"
                type="button"
                :data-testid="`manual-sync-${view.id}`"
                :disabled="busyId === view.id || bulkBusy"
                @click="onManualRetry(view)"
              >
                {{ busyId === view.id ? '核对中…' : '手工补传' }}
              </button>
              <button
                v-if="view.syncClass === 'settled'"
                class="btn small danger-ghost"
                type="button"
                :data-testid="`clear-todo-${view.id}`"
                :disabled="busyId === view.id"
                @click="onClearTodo(view)"
              >
                清理原待办
              </button>
            </td>
          </tr>
          <tr v-if="!filteredViews.length">
            <td colspan="6" class="empty-state">
              {{ classFilter === 'all' ? '当前没有读数待办。可在下方登记弱网现场读数，或载入 R17 演练场景。' : '该分类下没有读数待办' }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="bulk-row">
      <button class="btn" type="button" data-testid="retry-all-reading" :disabled="bulkBusy || !views.length" @click="onRetryAll">
        {{ bulkBusy ? '批量补传中…' : '全部手工补传（逐笔幂等核对）' }}
      </button>
      <button class="btn" type="button" data-testid="clear-settled" :disabled="!settledViews.length || bulkBusy" @click="onClearSettled">
        清理所有已落单待办（{{ settledViews.length }}）
      </button>
      <span class="bulk-hint">手工与自动补传共用同一套编号核对与并发合并，同一读数只占一个有效登记号。</span>
    </div>

    <!-- 其它模块的普通队列 -->
    <template v-if="otherQueue.length">
      <h3 style="margin-top: 24px">其它模块同步队列</h3>
      <div class="table-scroll"><table class="data-table">
        <thead>
          <tr><th>操作</th><th>模块</th><th>创建时间</th><th>重试次数</th><th>状态</th><th>操作</th></tr>
        </thead>
        <tbody>
          <tr v-for="item in otherQueue" :key="item.id" :data-testid="`queue-item-${item.id}`">
            <td>{{ actionLabel(item.action) }}</td>
            <td>{{ item.moduleKey }}</td>
            <td>{{ formatTime(item.createdAt) }}</td>
            <td>{{ item.retryCount }}</td>
            <td>
              <span v-if="item.retryCount > 3 && item.lastError" class="error-text">失败</span>
              <span v-else class="success-text">等待</span>
            </td>
            <td>
              <button v-if="item.retryCount > 3" class="btn small" @click="removeQueue(item.id)">移除</button>
            </td>
          </tr>
        </tbody>
      </table></div>
    </template>

    <!-- 现场弱网登记：创建原待办 -->
    <h3 style="margin-top: 28px">现场读数登记（先进原待办，弱网不丢数）</h3>
    <form class="field-form" data-testid="field-reading-form" @submit.prevent="submitTodoForm">
      <label class="field-item">
        <span>仪表编号 / 点位 *</span>
        <input v-model="todoForm.meterCode" data-testid="todo-meter" required placeholder="例如 ELV-PR-017（1号电梯口压力表）" />
      </label>
      <label class="field-item">
        <span>抄表时间（原始采集时间）*</span>
        <input v-model="todoForm.collectedAt" data-testid="todo-collected-at" required placeholder="2026-12-08 08:42:10" />
      </label>
      <label class="field-item narrow">
        <span>当前读数 *</span>
        <input v-model="todoForm.value" data-testid="todo-value" required inputmode="decimal" placeholder="40" />
      </label>
      <label class="field-item narrow">
        <span>计量单位</span>
        <input v-model="todoForm.unit" data-testid="todo-unit" placeholder="kPa" />
      </label>
      <label class="field-item narrow">
        <span>首次受理编号（留空自动 R 序列）</span>
        <input v-model="todoForm.registrationNo" data-testid="todo-reg-no" placeholder="R17" />
      </label>
      <label class="field-item">
        <span>现场点位</span>
        <input v-model="todoForm.location" data-testid="todo-location" placeholder="例如 1号电梯口" />
      </label>
      <label class="field-item">
        <span>现场凭据编号 / 照片号</span>
        <input v-model="todoForm.credentialNo" data-testid="todo-credential" placeholder="例如 CRED-R17-040 / PHOTO-R17-017" />
      </label>
      <label class="field-item narrow">
        <span>采集人</span>
        <input v-model="todoForm.operator" data-testid="todo-operator" placeholder="值班员" />
      </label>
      <div class="field-actions">
        <button class="btn primary" type="submit" data-testid="todo-submit" :disabled="formSubmitting">
          {{ formSubmitting ? '受理中…' : '受理为原待办并生成回执' }}
        </button>
        <span class="form-hint">受理即分配不可变的首次编号；未核对到台账前始终显示「待投递」，不会因联网冒充成功。</span>
      </div>
    </form>

    <!-- 登记回执档案 -->
    <div class="section-head" style="margin-top: 28px">
      <h3>登记回执档案（夜班对账）</h3>
      <input
        v-model="receiptQuery"
        class="receipt-search"
        data-testid="receipt-search"
        placeholder="输入 R17 / 仪表编号 / 读数检索回执"
      />
    </div>
    <div class="table-scroll">
      <table class="data-table">
        <thead>
          <tr><th>回执编号</th><th>交账状态</th><th>有效读数</th><th>仪表 / 点位</th><th>首次受理</th><th>台账行</th><th>回查</th></tr>
        </thead>
        <tbody>
          <tr
            v-for="receipt in filteredReceipts"
            :key="receipt.key"
            :data-testid="`receipt-card-${receipt.registrationNo}`"
          >
            <td><strong class="mono-no">{{ receipt.registrationNo }}</strong><div v-if="receipt.acceptedNo !== receipt.registrationNo" class="row-sub">受理号 {{ receipt.acceptedNo }}</div></td>
            <td>
              <span class="class-badge" :class="receipt.state === 'settled' ? 'settled' : 'pending'" data-testid="receipt-state">
                {{ receipt.state === 'settled' ? '已交账' : '已受理 · 待投递' }}
              </span>
            </td>
            <td>{{ receipt.snapshot.value || '—' }} {{ receipt.snapshot.unit }}</td>
            <td>{{ receipt.snapshot.meterCode || '—' }}<div v-if="receipt.evidence?.location" class="row-sub">{{ receipt.evidence.location }}</div></td>
            <td>{{ formatTime(receipt.firstAcceptedAt) }}</td>
            <td>{{ receipt.ledgerRowId ? `#${receipt.ledgerRowId}` : '—' }}</td>
            <td>
              <button class="link" type="button" :data-testid="`trace-open-${receipt.registrationNo}`" @click="openTrace(receipt.registrationNo)">
                追踪现场凭据
              </button>
            </td>
          </tr>
          <tr v-if="!filteredReceipts.length">
            <td colspan="7" class="empty-state">暂无登记回执。载入 R17 演练场景或在上方受理一笔现场读数。</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 日报回查 -->
    <h3 style="margin-top: 28px">领班日报回查 · 每个有效数值追到现场凭据</h3>
    <div class="trace-bar">
      <input
        v-model="traceQuery"
        data-testid="trace-query-input"
        placeholder="输入登记编号（R17）、仪表编号或日报日期（2026-12-08）"
        @keydown.enter="openTrace(traceQuery)"
      />
      <button class="btn primary" type="button" data-testid="trace-query-btn" @click="openTrace(traceQuery)">回查凭据链</button>
      <button class="btn" type="button" data-testid="trace-quick-r17" @click="openTrace('R17')">R17 · 40 kPa</button>
      <button class="btn" type="button" data-testid="trace-quick-date" @click="openTrace('2026-12-08')">当日日报</button>
    </div>

    <!-- 存储信息 -->
    <h3 style="margin-top: 24px">本地存储</h3>
    <div class="storage-cards">
      <div class="storage-card" v-for="info in storageInfo" :key="info.label">
        <span class="storage-label">{{ info.label }}</span>
        <strong class="storage-value">{{ info.value }}</strong>
      </div>
    </div>

    <div class="actions-row" style="margin-top: 24px; display: flex; gap: 12px; flex-wrap: wrap">
      <button class="btn" data-testid="clear-cache" @click="clearCache">清理缓存</button>
      <button class="btn" data-testid="reload-page" @click="reloadPage">刷新页面</button>
      <button class="btn danger" data-testid="reset-all" @click="resetAll">重置所有数据</button>
    </div>

    <footer class="page-foot">
      <span>上次同步: {{ lastSyncText }}</span>
      <span v-if="syncResult" :class="syncResult.failed > 0 ? 'error-text' : 'success-text'" data-testid="sync-result">
        同步结果: {{ syncResult.synced }} 项办理, {{ syncResult.failed }} 失败
      </span>
    </footer>

    <!-- 回执详情抽屉 -->
    <div v-if="activeView" class="modal-backdrop drawer-backdrop" data-testid="receipt-drawer-backdrop" @click.self="closeDrawer">
      <div class="modal receipt-drawer" data-testid="receipt-drawer" role="dialog" aria-modal="true" aria-label="登记回执详情">
        <header class="drawer-head">
          <div>
            <h3>登记回执 · <span class="mono-no" data-testid="drawer-reg-no">{{ activeView.meta.registrationNo }}</span></h3>
            <span class="class-badge" :class="activeView.syncClass" data-testid="drawer-class">
              {{ activeView.syncClass === 'settled' ? '已落单 · 已交账' : '待投递' }}
            </span>
          </div>
          <button class="drawer-close" type="button" data-testid="drawer-close" aria-label="关闭" @click="closeDrawer">×</button>
        </header>

        <div class="retry-preview" :class="activeView.syncClass" data-testid="retry-preview">
          <strong>{{ activeView.syncClass === 'settled' ? '本次重试不会再次登记' : '本次补传将首次登记' }}</strong>
          <p>{{ activeView.preview }}</p>
        </div>

        <dl class="snapshot-grid" data-testid="original-snapshot">
          <dt>原始仪表 / 点位</dt><dd data-testid="original-meter">{{ activeView.snapshot.meterCode || '—' }}</dd>
          <dt>原始采集时间</dt><dd data-testid="original-collected-at">{{ activeView.snapshot.collectedAt || '—' }}</dd>
          <dt>原始读数</dt><dd data-testid="original-value">{{ activeView.snapshot.value || '—' }} {{ activeView.snapshot.unit }}</dd>
          <dt>首次受理时间</dt><dd>{{ formatTime(activeView.meta.firstAcceptedAt) }}</dd>
          <dt>负责人</dt><dd>{{ activeView.snapshot.operator || '—' }}</dd>
        </dl>

        <!-- 待投递：可在原待办上更正，编号不变 -->
        <div v-if="activeView.syncClass === 'pending'" class="edit-box" data-testid="todo-edit-box">
          <h4>在原待办上接着办（编号不变）</h4>
          <div class="edit-grid">
            <label><span>仪表编号</span><input v-model="editForm.meterCode" data-testid="edit-meter" /></label>
            <label><span>采集时间</span><input v-model="editForm.collectedAt" data-testid="edit-collected-at" /></label>
            <label><span>读数</span><input v-model="editForm.value" data-testid="edit-value" /></label>
            <label><span>单位</span><input v-model="editForm.unit" data-testid="edit-unit" /></label>
          </div>
          <button class="btn" type="button" data-testid="save-edit-btn" :disabled="editSaving" @click="saveEdit">保存更正（保留 {{ activeView.meta.registrationNo }}）</button>
        </div>

        <div class="drawer-block" data-testid="ledger-reconcile">
          <h4>台账对账</h4>
          <template v-if="activeView.syncClass === 'settled' && activeView.match">
            <p>台账有效编号：<strong class="mono-no" data-testid="drawer-ledger-no">{{ activeView.match.registrationNo }}</strong>
              （与同步清单编号一致，沿用已有读数编号对账）</p>
            <p>台账行：#{{ activeView.match.rowId }} · 命中方式：{{ matchLabel(activeView.match.matchedBy) }}</p>
            <p v-if="activeView.match.duplicateCount > 1" class="dup-warn" data-testid="duplicate-warning">
              台账中检出 {{ activeView.match.duplicateCount }} 条同笔记录；系统只认原待办对应的有效编号 {{ activeView.match.registrationNo }}。
            </p>
          </template>
          <p v-else class="pending-text">台账中尚未找到该读数；补传成功后这里会显示台账行与有效编号。</p>
        </div>

        <div class="drawer-block" data-testid="evidence-block">
          <h4>现场凭据</h4>
          <ul class="credential-list">
            <li v-for="line in evidenceLines(activeView)" :key="line">{{ line }}</li>
          </ul>
        </div>

        <div class="drawer-block">
          <h4>回执轨迹</h4>
          <ol class="attempt-timeline" data-testid="attempt-timeline">
            <li v-for="(attempt, idx) in activeView.meta.attempts" :key="idx" :data-channel="attempt.channel">
              <span class="attempt-time">{{ formatTime(attempt.at) }} · {{ channelLabel(attempt.channel) }}</span>
              <span class="attempt-msg" :class="`outcome-${attempt.outcome}`">{{ attempt.message }}</span>
            </li>
          </ol>
        </div>

        <p v-if="drawerMessage" class="drawer-message" :class="drawerMessageType" data-testid="drawer-message">{{ drawerMessage }}</p>

        <footer class="drawer-actions">
          <button class="btn primary" type="button" data-testid="drawer-manual-sync" :disabled="busyId === activeView.id" @click="onManualRetry(activeView, true)">
            {{ busyId === activeView.id ? '核对中…' : (activeView.syncClass === 'settled' ? '再次补传核对（不重复登记）' : '手工补传这一笔') }}
          </button>
          <button
            v-if="activeView.syncClass === 'settled'"
            class="btn danger-ghost"
            type="button"
            data-testid="drawer-clear-todo"
            @click="onClearTodo(activeView, true)"
          >
            清理原待办
          </button>
          <RouterLink class="btn" :to="`/reading`" data-testid="goto-reading-ledger">去读数台账核对</RouterLink>
          <button class="btn ghost" type="button" data-testid="drawer-close-bottom" @click="closeDrawer">关闭</button>
        </footer>
      </div>
    </div>

    <!-- 凭据回查抽屉 -->
    <div v-if="traceChain" class="modal-backdrop drawer-backdrop" data-testid="trace-backdrop" @click.self="closeTrace">
      <div class="modal trace-drawer" data-testid="trace-drawer" role="dialog" aria-modal="true" aria-label="日报回查现场凭据">
        <header class="drawer-head">
          <div>
            <h3>日报回查 · 现场凭据链</h3>
            <p class="trace-query-echo">查询：{{ traceChain.query }}</p>
          </div>
          <button class="drawer-close" type="button" data-testid="trace-close" aria-label="关闭" @click="closeTrace">×</button>
        </header>

        <div v-if="traceLoading" class="empty-state">正在沿日报 → 读数 → 凭据追溯…</div>
        <template v-else-if="!traceChain.found">
          <p class="empty-state" data-testid="trace-not-found">未找到与「{{ traceChain.query }}」对应的有效读数或日报。</p>
        </template>

        <template v-else-if="traceChain.entries">
          <p class="trace-date-hint">日报日期 {{ traceChain.date }} 下共 {{ traceChain.entries.length }} 个有效数值：</p>
          <div class="trace-entry-list">
            <button
              v-for="entry in traceChain.entries"
              :key="entry.registrationNo"
              class="trace-entry-card"
              type="button"
              :data-testid="`trace-entry-${entry.registrationNo}`"
              @click="openTrace(entry.registrationNo!)"
            >
              <strong class="mono-no">{{ entry.registrationNo }}</strong>
              <span>{{ entry.snapshot?.value }} {{ entry.snapshot?.unit }} · {{ entry.snapshot?.meterCode }}</span>
              <span class="trace-entry-go">查看凭据 →</span>
            </button>
          </div>
          <div v-if="traceChain.reports.length" class="drawer-block">
            <h4>关联日报</h4>
            <ul><li v-for="r in traceChain.reports" :key="String(r.id)">{{ r['登记编号'] }} · {{ r['日报日期'] }} · {{ r['巡检区域'] }}</li></ul>
          </div>
        </template>

        <template v-else>
          <div class="trace-reading-head" data-testid="trace-reading-head">
            <span class="mono-no trace-no" data-testid="trace-reg-no">{{ traceChain.registrationNo }}</span>
            <span class="trace-value" data-testid="trace-value">{{ traceChain.snapshot?.value }} {{ traceChain.snapshot?.unit }}</span>
            <span class="class-badge settled">有效登记</span>
          </div>
          <dl class="snapshot-grid">
            <dt>仪表 / 点位</dt><dd>{{ traceChain.snapshot?.meterCode || '—' }}</dd>
            <dt>采集时间</dt><dd>{{ traceChain.snapshot?.collectedAt || '—' }}</dd>
            <dt>采集人</dt><dd>{{ traceChain.snapshot?.operator || '—' }}</dd>
          </dl>
          <div class="drawer-block">
            <h4>现场凭据（领班回查依据）</h4>
            <ul class="credential-list" data-testid="credential-lines">
              <li v-for="line in traceChain.credentialLines" :key="line">{{ line }}</li>
            </ul>
          </div>
          <div v-if="traceChain.reports.length" class="drawer-block" data-testid="trace-reports">
            <h4>日报关联</h4>
            <ul>
              <li v-for="report in traceChain.reports" :key="String(report.id)">
                日报 {{ report['登记编号'] }}（{{ report['日报日期'] }} · {{ report['巡检区域'] }}）
              </li>
            </ul>
          </div>
          <div v-if="traceChain.receipt" class="drawer-block">
            <h4>登记回执</h4>
            <p>编号 {{ traceChain.receipt.registrationNo }} · 状态 {{ traceChain.receipt.state === 'settled' ? '已交账' : '待投递' }} · 原待办 {{ traceChain.receipt.todoId }}</p>
          </div>
        </template>

        <footer class="drawer-actions">
          <RouterLink class="btn primary" :to="`/report`" data-testid="goto-report">去巡检日报回查</RouterLink>
          <button class="btn ghost" type="button" @click="closeTrace">关闭</button>
        </footer>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useRoute } from 'vue-router'
import { useNetworkStatus, triggerSync } from '@/pwa/network-status'
import { getPendingQueue, removeQueueItem, allRowsSync } from '@/data/local-store'
import { clearAllCaches } from '@/pwa/register'
import { MODULES } from '@/data/modules'
import type { OfflineQueueItem, ReadingTodoView, RegistrationReceipt, ReadingTraceChain, ReadingSettlement } from '@/data/types'
import {
  getReadingTodoViews,
  listRegistrationReceipts,
  acceptReading,
  manualRetryReadingTodo,
  retryAllReadingTodos,
  removeReadingTodo,
  clearSettledReadingTodos,
  updateReadingTodoSnapshot,
  traceReading as fetchTrace,
  loadR17DrillScenario,
} from '@/api/reading-recovery'
import { MATCH_LABELS } from '@/domain/reading-recovery'

const route = useRoute()
const { status, isOnline, lastOnlineTime } = useNetworkStatus()

const queue = ref<OfflineQueueItem[]>([])
const views = ref<ReadingTodoView[]>([])
const receipts = ref<RegistrationReceipt[]>([])
const syncing = ref(false)
const scenarioLoading = ref(false)
const formSubmitting = ref(false)
const bulkBusy = ref(false)
const busyId = ref<string | null>(null)
const syncResult = ref<{ synced: number; failed: number } | null>(null)
const lastSyncTime = ref(Date.now())
const notice = ref<{ type: 'ok' | 'err'; text: string } | null>(null)

const classFilter = ref<'all' | 'settled' | 'pending'>('all')
const receiptQuery = ref('')
const traceQuery = ref('')
const traceChain = ref<ReadingTraceChain | null>(null)
const traceLoading = ref(false)

const activeId = ref<string | null>(null)
const drawerMessage = ref('')
const drawerMessageType = ref<'ok' | 'err'>('ok')
const editSaving = ref(false)
const editForm = ref({ meterCode: '', collectedAt: '', value: '', unit: '' })

const todoForm = ref({
  meterCode: '',
  collectedAt: new Date().toLocaleString('sv-SE'),
  value: '',
  unit: 'kPa',
  registrationNo: '',
  location: '',
  credentialNo: '',
  operator: '',
})

const networkClass = computed(() => ({
  'network-online': isOnline.value,
  'network-offline': !isOnline.value,
  'network-reconnecting': status.value === 'reconnecting',
}))
const statusText = computed(() => (status.value === 'online' ? '在线' : status.value === 'reconnecting' ? '同步中' : '离线'))
const statusDetail = computed(() => (isOnline.value ? '可以正常同步数据' : '数据暂存在本机，恢复网络后自动核对同步'))
const lastSyncText = computed(() => new Date(lastSyncTime.value).toLocaleString())

const settledViews = computed(() => views.value.filter((v) => v.syncClass === 'settled'))
const pendingViews = computed(() => views.value.filter((v) => v.syncClass === 'pending'))
const classTabs = computed(() => [
  { value: 'all' as const, label: '全部', count: views.value.length },
  { value: 'settled' as const, label: '已落单', count: settledViews.value.length },
  { value: 'pending' as const, label: '待投递', count: pendingViews.value.length },
])
const filteredViews = computed(() => {
  if (classFilter.value === 'all') return views.value
  return views.value.filter((v) => v.syncClass === classFilter.value)
})
const otherQueue = computed(() => queue.value.filter((item) => item.moduleKey !== 'reading'))

const filteredReceipts = computed(() => {
  const q = receiptQuery.value.trim().toLowerCase()
  const list = receipts.value
  if (!q) return list
  return list.filter((r) => {
    const hay = [
      r.registrationNo,
      r.acceptedNo,
      r.todoId,
      r.snapshot.meterCode,
      r.snapshot.value,
      r.snapshot.unit,
      r.evidence?.location,
      r.evidence?.credentialNo,
    ].filter(Boolean).join(' ').toLowerCase()
    return hay.includes(q)
  })
})

const activeView = computed<ReadingTodoView | null>(() => views.value.find((v) => v.id === activeId.value) ?? null)

const storageInfo = computed(() => {
  try {
    const all = allRowsSync()
    const keys = Object.keys(all)
    const totalRows = MODULES.reduce((sum, m) => sum + (all[m.key] || []).length, 0)
    const lsSize = typeof window !== 'undefined' && window.localStorage ? new Blob([JSON.stringify(window.localStorage)]).size : 0
    return [
      { label: '模块数', value: keys.length },
      { label: '总记录数', value: totalRows },
      { label: 'localStorage 大小', value: `${(lsSize / 1024).toFixed(1)} KB` },
      { label: '队列条目', value: queue.value.length },
    ]
  } catch {
    return [
      { label: '模块数', value: 0 },
      { label: '总记录数', value: 0 },
      { label: '存储大小', value: '0 KB' },
      { label: '队列条目', value: 0 },
    ]
  }
})

function actionLabel(action: string): string {
  const map: Record<string, string> = { create: '新建', update: '更新', action: '操作' }
  return map[action] || action
}

function formatTime(ts: number | string | undefined): string {
  if (ts === undefined || ts === null || ts === '') return '—'
  if (typeof ts === 'number') return new Date(ts).toLocaleString()
  return String(ts)
}

function matchLabel(matchedBy: ReadingSettlement['matchedBy']): string {
  return MATCH_LABELS[matchedBy] ?? String(matchedBy)
}

function channelLabel(channel: string): string {
  const map: Record<string, string> = {
    'first-accept': '首次受理',
    manual: '人工补传',
    auto: '自动同步',
    reconcile: '对账核对',
  }
  return map[channel] ?? channel
}

function evidenceLines(view: ReadingTodoView): string[] {
  const lines: string[] = []
  const ev = view.evidence
  if (ev?.credentialNo) lines.push(`现场凭据编号：${ev.credentialNo}`)
  if (ev?.photoRef) lines.push(`现场照片：${ev.photoRef}${ev.photoName ? `（${ev.photoName}）` : ''}`)
  if (ev?.location) lines.push(`现场点位：${ev.location}`)
  if (ev?.collectedBy) lines.push(`采集人：${ev.collectedBy}`)
  if (ev?.capturedAt) lines.push(`凭据采集时间：${ev.capturedAt}`)
  if (typeof ev?.latitude === 'number' && typeof ev?.longitude === 'number') {
    lines.push(`定位坐标：${ev.latitude.toFixed(5)}, ${ev.longitude.toFixed(5)}（±${ev.accuracy ?? '?'} 米）`)
  }
  if (ev?.source) lines.push(`网络场景：${ev.source}`)
  if (!lines.length) lines.push('该待办未附带现场凭据；补传落盘后可在台账行查看盖章信息。')
  return lines
}

async function refreshAll(): Promise<void> {
  try {
    const [q, vs, rs] = await Promise.all([getPendingQueue(), getReadingTodoViews(), listRegistrationReceipts()])
    queue.value = q
    views.value = vs
    receipts.value = rs
    if (activeId.value && !vs.some((v) => v.id === activeId.value)) {
      // 待办被清理后抽屉仍可展示回执摘要：保留打开状态由回执兜底，这里不强制关闭
    }
  } catch (err) {
    notice.value = { type: 'err', text: err instanceof Error ? err.message : '同步清单加载失败' }
  }
}

function showNotice(type: 'ok' | 'err', text: string): void {
  notice.value = { type, text }
}

async function syncNow(): Promise<void> {
  syncing.value = true
  syncResult.value = null
  try {
    syncResult.value = await triggerSync()
    lastSyncTime.value = Date.now()
    await refreshAll()
    showNotice(
      syncResult.value.failed > 0 ? 'err' : 'ok',
      `自动同步办理完成：${syncResult.value.synced} 项核对/落单，${syncResult.value.failed} 项失败；已落单读数不会重复登记。`,
    )
  } catch (err) {
    syncResult.value = { synced: 0, failed: 1 }
    showNotice('err', err instanceof Error ? err.message : '同步失败')
  } finally {
    syncing.value = false
  }
}

function openDrawer(view: ReadingTodoView): void {
  activeId.value = view.id
  drawerMessage.value = ''
  editForm.value = {
    meterCode: view.snapshot.meterCode,
    collectedAt: view.snapshot.collectedAt,
    value: view.snapshot.value,
    unit: view.snapshot.unit,
  }
}

function closeDrawer(): void {
  activeId.value = null
  drawerMessage.value = ''
}

async function onManualRetry(view: ReadingTodoView, fromDrawer = false): Promise<void> {
  busyId.value = view.id
  drawerMessage.value = ''
  try {
    const result = await manualRetryReadingTodo(view.id)
    await refreshAll()
    if (result.ok) {
      drawerMessageType.value = 'ok'
      drawerMessage.value = result.message
      showNotice('ok', result.message)
    } else {
      drawerMessageType.value = 'err'
      drawerMessage.value = result.message
      showNotice('err', result.message)
    }
    if (!fromDrawer) {
      const updated = views.value.find((v) => v.id === view.id)
      if (updated) openDrawer(updated)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '手工补传失败'
    drawerMessageType.value = 'err'
    drawerMessage.value = msg
    showNotice('err', msg)
  } finally {
    busyId.value = null
  }
}

async function onRetryAll(): Promise<void> {
  bulkBusy.value = true
  try {
    const results = await retryAllReadingTodos()
    await refreshAll()
    const inserted = results.filter((r) => r.outcome === 'inserted').length
    const adopted = results.filter((r) => r.outcome === 'adopted' || r.outcome === 'noop').length
    const failed = results.filter((r) => !r.ok).length
    showNotice(failed ? 'err' : 'ok', `全部手工补传完成：首次落盘 ${inserted} 笔，核对已落单 ${adopted} 笔，失败 ${failed} 笔；每个读数仍只有一个有效编号。`)
  } catch (err) {
    showNotice('err', err instanceof Error ? err.message : '批量补传失败')
  } finally {
    bulkBusy.value = false
  }
}

async function onClearTodo(view: ReadingTodoView, fromDrawer = false): Promise<void> {
  try {
    await removeReadingTodo(view.id)
    await refreshAll()
    if (fromDrawer) closeDrawer()
    showNotice('ok', `原待办 ${view.meta.registrationNo} 已清理；台账有效编号 ${view.registrationNo} 与回执档案保留，不影响对账。`)
  } catch (err) {
    showNotice('err', err instanceof Error ? err.message : '清理待办失败')
  }
}

async function onClearSettled(): Promise<void> {
  try {
    const count = await clearSettledReadingTodos()
    await refreshAll()
    if (activeId.value && !views.value.some((v) => v.id === activeId.value)) closeDrawer()
    showNotice('ok', `已清理 ${count} 条已落单原待办；回执档案仍可按编号查账。`)
  } catch (err) {
    showNotice('err', err instanceof Error ? err.message : '清理失败')
  }
}

async function saveEdit(): Promise<void> {
  if (!activeView.value) return
  editSaving.value = true
  try {
    await updateReadingTodoSnapshot(activeView.value.id, { ...editForm.value })
    await refreshAll()
    drawerMessageType.value = 'ok'
    drawerMessage.value = '原始记录已在原待办上更正，首次受理编号保持不变。'
  } catch (err) {
    drawerMessageType.value = 'err'
    drawerMessage.value = err instanceof Error ? err.message : '保存更正失败'
  } finally {
    editSaving.value = false
  }
}

async function submitTodoForm(): Promise<void> {
  if (!todoForm.value.meterCode.trim() || !todoForm.value.value.trim() || !todoForm.value.collectedAt.trim()) {
    showNotice('err', '请填写仪表编号、抄表时间和当前读数')
    return
  }
  formSubmitting.value = true
  try {
    const result = await acceptReading({
      meterCode: todoForm.value.meterCode,
      collectedAt: todoForm.value.collectedAt.replace('T', ' '),
      value: todoForm.value.value,
      unit: todoForm.value.unit,
      registrationNo: todoForm.value.registrationNo,
      operator: todoForm.value.operator,
      location: todoForm.value.location,
      credentialNo: todoForm.value.credentialNo,
    })
    await refreshAll()
    showNotice('ok', `已受理：原待办 ${result.todoId}，首次登记回执编号 ${result.registrationNo}；未落台账前保持「待投递」。`)
    todoForm.value.meterCode = ''
    todoForm.value.value = ''
    todoForm.value.registrationNo = ''
    todoForm.value.location = ''
    todoForm.value.credentialNo = ''
    todoForm.value.collectedAt = new Date().toLocaleString('sv-SE')
    const created = views.value.find((v) => v.id === result.todoId)
    if (created) openDrawer(created)
  } catch (err) {
    showNotice('err', err instanceof Error ? err.message : '受理失败')
  } finally {
    formSubmitting.value = false
  }
}

async function onLoadScenario(): Promise<void> {
  scenarioLoading.value = true
  try {
    const result = await loadR17DrillScenario()
    classFilter.value = 'all'
    receiptQuery.value = ''
    await refreshAll()
    const r17 = views.value.find((v) => v.id === `reading-todo-${result.r17No}`)
    if (r17) openDrawer(r17)
    showNotice('ok', `已载入演练场景：${result.r17No}（40 kPa，台账已落单、确认迟到）与 ${result.r18No}（待投递）。可对 R17 点「手工补传」验证不会重复登记。`)
  } catch (err) {
    showNotice('err', err instanceof Error ? err.message : '场景载入失败')
  } finally {
    scenarioLoading.value = false
  }
}

async function openTrace(query: string): Promise<void> {
  const q = query.trim()
  if (!q) {
    showNotice('err', '请输入登记编号、仪表编号或日报日期')
    return
  }
  traceQuery.value = q
  traceLoading.value = true
  traceChain.value = null
  try {
    traceChain.value = await fetchTrace(q)
  } catch (err) {
    traceChain.value = { query: q, found: false, reports: [], credentialLines: [] }
    showNotice('err', err instanceof Error ? err.message : '回查失败')
  } finally {
    traceLoading.value = false
  }
}

function closeTrace(): void {
  traceChain.value = null
}

async function removeQueue(id: string): Promise<void> {
  await removeQueueItem(id)
  await refreshAll()
}

function clearCache(): void {
  void clearAllCaches()
  showNotice('ok', '已请求清理 Service Worker 缓存（不影响本地台账与待办）')
}

function reloadPage(): void {
  window.location.reload()
}

function resetAll(): void {
  if (window.confirm('确定要重置所有数据吗？此操作不可撤销。')) {
    window.localStorage.clear()
    window.location.reload()
  }
}

let refreshTimer: ReturnType<typeof setInterval> | null = null
function onVisibility(): void {
  if (document.visibilityState === 'visible') void refreshAll()
}

onMounted(async () => {
  await refreshAll()
  if (typeof route.query.trace === 'string' && route.query.trace) {
    void openTrace(route.query.trace)
  }
  refreshTimer = setInterval(() => {
    if (!busyId.value && !bulkBusy.value) void refreshAll()
  }, 4000)
  document.addEventListener('visibilitychange', onVisibility)
})

onUnmounted(() => {
  if (refreshTimer) clearInterval(refreshTimer)
  document.removeEventListener('visibilitychange', onVisibility)
})

// 保留 lastOnlineTime 引用以维持网络状态订阅语义
void lastOnlineTime
</script>

<style scoped>
.sync-page { padding: 24px; }
.page-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.page-desc { color: #50665e; font-size: 13px; max-width: 760px; line-height: 1.7; }
.scenario-btn { background: #173c32; color: #eaf3ec; border-color: #173c32; white-space: nowrap; }
.scenario-btn:hover { background: #254d40; }
.sync-notice { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-radius: 8px; margin: 12px 0; font-size: 13px; }
.sync-notice.ok { background: #ecfdf3; border: 1px solid #abefc6; color: #067647; }
.sync-notice.err { background: #fef3f2; border: 1px solid #fecdca; color: #b42318; }
.notice-close { margin-left: auto; border: none; background: none; font-size: 18px; cursor: pointer; color: inherit; line-height: 1; }

.network-status { display: flex; align-items: center; gap: 16px; padding: 16px 20px; border-radius: 10px; border: 1px solid #cfdbd5; margin-top: 16px; }
.network-online { background: #f0fdf4; border-color: #bbf7d0; }
.network-offline { background: #fef2f2; border-color: #fecaca; }
.network-reconnecting { background: #fffbeb; border-color: #fde68a; }
.status-dot { width: 12px; height: 12px; border-radius: 50%; flex-shrink: 0; }
.network-online .status-dot { background: #22c55e; }
.network-offline .status-dot { background: #ef4444; }
.network-reconnecting .status-dot { background: #f59e0b; animation: pulse 1.5s infinite; }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
.status-info { flex: 1; }
.status-info strong { display: block; font-size: 15px; }
.status-info span { font-size: 13px; color: #50665e; }

.recovery-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px; margin-top: 18px; }
.recovery-card { background: #fff; border: 1px solid #cfdbd5; border-top: 3px solid #708c70; border-radius: 10px; padding: 14px 18px; display: flex; flex-direction: column; gap: 4px; }
.recovery-card.pending { border-top-color: #d97706; }
.recovery-card.settled { border-top-color: #16a34a; }
.recovery-card.receipts { border-top-color: #1f6feb; }
.recovery-label { font-size: 12px; color: #50665e; }
.recovery-value { font: 600 26px/1.3 'IBM Plex Mono', monospace; color: #192e27; }
.recovery-card small { font-size: 12px; color: #64748b; line-height: 1.5; }

.section-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-top: 24px; }
.section-head h3 { margin: 0; }
.class-tabs { display: flex; gap: 6px; flex-wrap: wrap; }
.class-tab { border: 1px solid #cfdbd5; background: #fff; border-radius: 999px; padding: 6px 14px; font-size: 13px; cursor: pointer; color: #344e40; }
.class-tab.active { background: #173c32; border-color: #173c32; color: #fff; font-weight: 600; }

.recovery-table td { vertical-align: top; }
.recovery-row[data-sync-class='settled'] { background: #f6fbf7; }
.recovery-row[data-sync-class='pending'] { background: #fffdf5; }
.class-badge { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.class-badge.settled { background: #dcfce7; color: #166534; border: 1px solid #86efac; }
.class-badge.pending { background: #fef3c7; color: #92400e; border: 1px solid #fcd34d; }
.row-error { margin-top: 6px; font-size: 11px; color: #b42318; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.reading-main { min-width: 200px; }
.reading-value { font: 700 20px/1.2 'IBM Plex Mono', monospace; color: #192e27; }
.reading-unit { font-size: 12px; color: #50665e; margin-left: 4px; font-weight: 500; }
.reading-meta { font-size: 12px; color: #50665e; margin-top: 2px; }
.evidence-loc { color: #175849; }
.reg-no { font: 700 15px 'IBM Plex Mono', monospace; color: #175849; }
.mono-no { font-family: 'IBM Plex Mono', ui-monospace, monospace; font-weight: 700; }
.row-sub { font-size: 11px; color: #64748b; margin-top: 3px; }
.ledger-no { font: 700 15px 'IBM Plex Mono', monospace; color: #166534; }
.pending-text { color: #b45309; font-size: 13px; }
.dup-warn { color: #b42318; font-size: 12px; font-weight: 600; margin-top: 4px; }
.row-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.btn { padding: 6px 14px; border: 1px solid #9eafa4; border-radius: 6px; background: #fff; cursor: pointer; font-size: 13px; min-height: 34px; }
.btn.small { padding: 4px 10px; font-size: 12px; min-height: 28px; }
.btn.primary { background: #175849; border-color: #175849; color: #fff; }
.btn.primary:hover { background: #1d6b58; }
.btn.ghost { background: transparent; }
.btn.danger { color: #dc2626; border-color: #fca5a5; }
.btn.danger-ghost { color: #b42318; border-color: #fecdca; background: #fff; }
.btn:disabled { opacity: 0.55; cursor: wait; }
.link { border: none; background: none; color: #175849; cursor: pointer; padding: 0; font-size: 13px; text-align: left; }

.bulk-row { display: flex; align-items: center; gap: 12px; margin-top: 12px; flex-wrap: wrap; }
.bulk-hint { font-size: 12px; color: #64748b; }

.field-form { background: #fff; border: 1px solid #cfdbd5; border-radius: 10px; padding: 16px; display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
.field-item { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #344e40; }
.field-item.narrow { min-width: 140px; }
.field-item input { font: inherit; border: 1px solid #9eafa4; border-radius: 6px; padding: 8px; }
.field-actions { grid-column: 1 / -1; display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.form-hint { font-size: 12px; color: #64748b; }

.receipt-search { border: 1px solid #9eafa4; border-radius: 6px; padding: 8px 12px; font-size: 13px; min-width: 260px; }
.trace-bar { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; background: #fff; border: 1px solid #cfdbd5; border-radius: 10px; padding: 14px; }
.trace-bar input { flex: 1; min-width: 240px; border: 1px solid #9eafa4; border-radius: 6px; padding: 9px 12px; font-size: 13px; }

.storage-cards { display: flex; gap: 16px; margin-top: 12px; flex-wrap: wrap; }
.storage-card { background: #fff; border: 1px solid #cfdbd5; border-radius: 8px; padding: 12px 16px; min-width: 120px; }
.storage-label { font-size: 12px; color: #64748b; display: block; }
.storage-value { font-size: 18px; font-weight: 700; color: #192e27; margin-top: 4px; display: block; }
.page-foot { margin-top: 24px; padding-top: 16px; border-top: 1px solid #cfdbd5; display: flex; justify-content: space-between; gap: 12px; color: #64748b; font-size: 13px; flex-wrap: wrap; }
.error-text { color: #ef4444; }
.success-text { color: #16a34a; }
.empty-state { text-align: center; color: #94a3b8; padding: 32px; }
.table-scroll { overflow-x: auto; }

/* 抽屉 */
.drawer-backdrop { z-index: 40; }
.receipt-drawer, .trace-drawer { width: min(680px, 100%); padding: 22px; }
.drawer-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 14px; }
.drawer-head h3 { margin: 0 0 8px; font-size: 20px; }
.drawer-close { border: none; background: #f1f5f2; width: 34px; height: 34px; border-radius: 50%; font-size: 20px; cursor: pointer; color: #344e40; flex-shrink: 0; }
.retry-preview { border-radius: 10px; padding: 12px 16px; margin-bottom: 16px; border: 1px solid; }
.retry-preview.settled { background: #f0fdf4; border-color: #86efac; }
.retry-preview.pending { background: #fffbeb; border-color: #fcd34d; }
.retry-preview strong { font-size: 14px; }
.retry-preview p { margin: 6px 0 0; font-size: 13px; line-height: 1.7; color: #334155; }
.snapshot-grid { display: grid; grid-template-columns: 130px 1fr; gap: 8px 12px; background: #f8faf8; border: 1px solid #e2e8e3; border-radius: 10px; padding: 14px 16px; margin: 0 0 16px; }
.snapshot-grid dt { font-size: 12px; color: #64748b; }
.snapshot-grid dd { margin: 0; font-size: 13px; font-weight: 600; word-break: break-all; }
.edit-box { border: 1px dashed #d97706; background: #fffdf5; border-radius: 10px; padding: 12px 16px; margin-bottom: 16px; }
.edit-box h4, .drawer-block h4 { margin: 0 0 10px; font-size: 14px; color: #173c32; }
.edit-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; margin-bottom: 10px; }
.edit-grid label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #50665e; }
.edit-grid input { border: 1px solid #9eafa4; border-radius: 6px; padding: 7px 9px; font-size: 13px; }
.drawer-block { margin-bottom: 16px; }
.drawer-block p { font-size: 13px; line-height: 1.7; margin: 4px 0; }
.credential-list { margin: 0; padding-left: 18px; }
.credential-list li { font-size: 13px; line-height: 1.9; }
.attempt-timeline { list-style: none; margin: 0; padding: 0; max-height: 220px; overflow-y: auto; }
.attempt-timeline li { display: flex; flex-direction: column; gap: 2px; padding: 8px 10px; border-left: 3px solid #cfdbd5; margin-bottom: 6px; background: #f8faf8; border-radius: 0 8px 8px 0; }
.attempt-timeline li[data-channel='manual'] { border-left-color: #1f6feb; }
.attempt-timeline li[data-channel='auto'] { border-left-color: #d97706; }
.attempt-timeline li[data-channel='first-accept'] { border-left-color: #175849; }
.attempt-time { font-size: 11px; color: #64748b; }
.attempt-msg { font-size: 12px; line-height: 1.6; }
.attempt-msg.outcome-adopted, .attempt-msg.outcome-inserted, .attempt-msg.outcome-accepted { color: #166534; }
.attempt-msg.outcome-failed { color: #b42318; }
.drawer-message { padding: 10px 14px; border-radius: 8px; font-size: 13px; margin: 8px 0; }
.drawer-message.ok { background: #ecfdf3; color: #067647; border: 1px solid #abefc6; }
.drawer-message.err { background: #fef3f2; color: #b42318; border: 1px solid #fecdca; }
.drawer-actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 18px; padding-top: 14px; border-top: 1px solid #e2e8e3; }
.drawer-actions .btn { text-decoration: none; display: inline-flex; align-items: center; }

.trace-query-echo { font-size: 12px; color: #64748b; margin: 4px 0 0; }
.trace-date-hint { font-size: 13px; color: #344e40; }
.trace-entry-list { display: flex; flex-direction: column; gap: 8px; margin: 10px 0 16px; }
.trace-entry-card { display: grid; grid-template-columns: 90px 1fr auto; gap: 12px; align-items: center; text-align: left; border: 1px solid #cfdbd5; background: #f8faf8; border-radius: 10px; padding: 12px 16px; cursor: pointer; font-size: 13px; }
.trace-entry-card:hover { border-color: #175849; background: #f0f7f2; }
.trace-entry-go { color: #175849; font-weight: 600; font-size: 12px; }
.trace-reading-head { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; margin-bottom: 14px; }
.trace-no { font-size: 22px; color: #173c32; }
.trace-value { font: 700 20px 'IBM Plex Mono', monospace; }

@media (max-width: 720px) {
  .sync-page { padding: 14px; }
  .snapshot-grid { grid-template-columns: 1fr; }
  .snapshot-grid dt { margin-top: 6px; }
  .receipt-search { min-width: 100%; }
  .trace-bar input { min-width: 100%; }
}
</style>
