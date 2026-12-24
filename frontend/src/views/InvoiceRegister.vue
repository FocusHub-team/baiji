<template>
  <div class="invoice-page">
    <!-- 顶部紧凑筛选栏（始终可见） -->
    <div class="ry-card top-filter-bar">
      <div class="filter-row">
        <el-radio-group v-model="quickTab" size="small" @change="onQuickTabChange">
          <el-radio-button value="ALL">全部已通过</el-radio-button>
          <el-radio-button value="PENDING">未开票待跟进</el-radio-button>
          <el-radio-button value="INVOICED">已开票</el-radio-button>
          <el-radio-button value="MISMATCH">户名异常</el-radio-button>
        </el-radio-group>

        <div class="search-inputs">
          <el-input
            v-model="query.keyword"
            size="small"
            placeholder="搜编号 / 供应商 / 发票号 / 户名"
            clearable
            style="width: 220px"
            @keyup.enter="handleSearch"
            @clear="handleSearch"
          />
          <el-input
            v-model="query.initiatorName"
            size="small"
            placeholder="发起人"
            clearable
            style="width: 96px"
            @keyup.enter="handleSearch"
            @clear="handleSearch"
          />
          <el-button type="primary" size="small" icon="Search" @click="handleSearch">搜索</el-button>
          <el-button size="small" icon="Refresh" @click="handleReset">重置</el-button>
        </div>
      </div>

      <div class="toolbar-row">
        <div class="toolbar-left">
          <el-dropdown split-button type="success" size="small" :disabled="syncing" @click="handleSyncFeishu('SYNC_AND_WRITEBACK')" @command="(cmd: any) => handleSyncFeishu(cmd)">
            <el-icon style="margin-right: 4px"><Refresh /></el-icon>
            {{ syncing ? '同步中...' : '同步并自动回填' }}
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="SYNC_AND_WRITEBACK">同步审批发票并自动回填飞书</el-dropdown-item>
                <el-dropdown-item command="SYNC_ONLY">仅同步到本地（不回填飞书）</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <el-button type="success" size="small" plain icon="Upload" :loading="batchBusy" @click="handleBatchSyncBitable">
            {{ selectedRows.length > 0 ? `批量回填 (${selectedRows.length})` : '批量回填' }}
          </el-button>
          <el-button type="primary" size="small" plain icon="Document" @click="openPreviewParseDialog">本地识别测试</el-button>
          <el-button size="small" icon="Plus" @click="openCreateDrawer">新增</el-button>
          <el-button size="small" icon="Download" :loading="exporting" @click="handleExport">导出 Excel</el-button>

          <template v-if="selectedRows.length > 0">
            <el-divider direction="vertical" />
            <span class="selected-tip">已选 {{ selectedRows.length }} 条</span>
            <el-button size="small" type="warning" :loading="batchBusy" @click="handleBatchRemind">批量合并催票</el-button>
          </template>
        </div>

        <div class="toolbar-right">
          <span class="dblclick-hint">提示：双击任意行可展开右侧完整抽屉</span>
          <el-radio-group v-model="viewMode" size="small" @change="onViewModeChange">
            <el-radio-button value="COMPACT">精简视图</el-radio-button>
            <el-radio-button value="FULL">完整财务列</el-radio-button>
          </el-radio-group>
          <el-popover placement="bottom-end" :width="200" trigger="click">
            <template #reference>
              <el-button size="small" icon="Setting" circle title="自定义显示列" />
            </template>
            <div style="font-size: 12px; font-weight: 600; margin-bottom: 8px">自定义显示列</div>
            <el-checkbox-group v-model="visibleCols" style="display: flex; flex-direction: column; gap: 4px">
              <el-checkbox v-for="c in optionalCols" :key="c.key" :value="c.key">{{ c.label }}</el-checkbox>
            </el-checkbox-group>
          </el-popover>
          <el-button size="small" icon="Refresh" circle title="刷新" @click="fetchList" />
        </div>
      </div>
    </div>

    <!-- 固定高度数据表格卡片：表头永远吸顶，横向滚动条固定在底部 -->
    <div class="ry-card table-card">
      <el-table
        :data="list"
        v-loading="loading"
        border
        stripe
        size="small"
        height="100%"
        style="width: 100%"
        highlight-current-row
        @selection-change="onSelectionChange"
        @row-dblclick="openEditDrawer"
      >
        <el-table-column type="selection" width="40" align="center" fixed="left" />
        <el-table-column prop="applyCode" label="申请编号" width="126" fixed="left">
          <template #default="{ row }">
            <a
              v-if="row.applyLink"
              :href="row.applyLink"
              target="_blank"
              class="code-link"
              title="在飞书中打开采购付款单"
              @click.stop
            >
              {{ row.applyCode }}
            </a>
            <span v-else>{{ row.applyCode }}</span>
          </template>
        </el-table-column>
        <el-table-column prop="initiatorName" label="发起人" width="72" />
        <el-table-column prop="supplierName1" label="供应商名称1" min-width="140" show-overflow-tooltip />
        <el-table-column label="付款金额" width="102" align="right">
          <template #default="{ row }">{{ formatMoney(row.paymentAmount) }}</template>
        </el-table-column>
        <el-table-column label="发票状态" width="90" align="center">
          <template #default="{ row }">
            <el-tag v-if="row.invoiceStatus === '已开票'" size="small" type="success">已开票</el-tag>
            <el-tag
              v-else-if="row.commentHasInvoice"
              size="small"
              type="primary"
              effect="plain"
              title="审批评论区已上传发票，已自动停止催票"
            >
              评论已传票
            </el-tag>
            <el-tag v-else size="small" type="warning" effect="plain">未开票</el-tag>
          </template>
        </el-table-column>

        <!-- 可选展开列 -->
        <el-table-column v-if="showCol('completedAt')" label="完成时间" width="136">
          <template #default="{ row }">{{ formatDateTime(row.completedAt) }}</template>
        </el-table-column>
        <el-table-column v-if="showCol('paymentEntity')" prop="paymentEntity" label="付款主体" min-width="165" show-overflow-tooltip />
        <el-table-column v-if="showCol('bankAccountName')" prop="bankAccountName" label="收款户名" min-width="155" show-overflow-tooltip />
        <el-table-column v-if="showCol('approvalInvoiceTag')" label="审批发票列" width="84" align="center">
          <template #default="{ row }">
            <el-tag size="small" :type="row.approvalInvoiceTag === '已开票' ? 'info' : 'warning'">
              {{ row.approvalInvoiceTag || '-' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column v-if="showCol('invoiceType')" prop="invoiceType" label="发票类型" width="118" show-overflow-tooltip />
        <el-table-column prop="invoiceNumber" label="数电发票号码" min-width="168" show-overflow-tooltip />
        <el-table-column v-if="showCol('taxRate')" prop="taxRate" label="税率" width="58" align="center" />
        <el-table-column v-if="showCol('category')" prop="category" label="类目" width="112" show-overflow-tooltip />
        <el-table-column v-if="showCol('quantity')" prop="quantity" label="数量" width="76" align="right" />
        <el-table-column v-if="showCol('taxIncludedUnitPrice')" label="含税单价" width="96" align="right">
          <template #default="{ row }">
            {{ row.taxIncludedUnitPrice !== null && row.taxIncludedUnitPrice !== undefined ? Number(row.taxIncludedUnitPrice).toFixed(4) : '-' }}
          </template>
        </el-table-column>
        <el-table-column v-if="showCol('amountExclTax')" label="不含税金额" width="102" align="right">
          <template #default="{ row }">{{ row.amountExclTax !== null ? formatMoney(row.amountExclTax) : '-' }}</template>
        </el-table-column>
        <el-table-column v-if="showCol('taxAmount')" label="税额" width="88" align="right">
          <template #default="{ row }">{{ row.taxAmount !== null ? formatMoney(row.taxAmount) : '-' }}</template>
        </el-table-column>
        <el-table-column label="价税合计" width="102" align="right">
          <template #default="{ row }">{{ row.totalAmount !== null ? formatMoney(row.totalAmount) : '-' }}</template>
        </el-table-column>
        <el-table-column prop="invoiceDate" label="开票日期" width="116" />
        <el-table-column label="户名核对" width="76" align="center">
          <template #default="{ row }">
            <el-tag v-if="row.sellerMatchStatus === 'MATCHED'" size="small" type="success">一致</el-tag>
            <el-tag v-else-if="row.sellerMatchStatus === 'MISMATCH'" size="small" type="danger">不一致</el-tag>
            <el-tag v-else size="small" type="info">待核对</el-tag>
          </template>
        </el-table-column>

        <!-- 单行不换行紧凑操作列（高频按钮全部一键直达） -->
        <el-table-column label="操作" width="230" fixed="right" align="center">
          <template #default="{ row }">
            <div class="row-actions">
              <el-button type="primary" link size="small" @click.stop="openUploadDialog(row)">识别</el-button>
              <el-button type="primary" link size="small" @click.stop="openEditDrawer(row)">编辑</el-button>
              <el-button
                :type="row.bitableSynced ? 'info' : 'success'"
                link
                size="small"
                :title="row.bitableSynced ? '已同步至飞书多维表格，点击可重新回写' : '回写到飞书多维表格'"
                @click.stop="handleSyncBitable(row)"
              >
                {{ row.bitableSynced ? '已回写' : '回写' }}
              </el-button>
              <el-button
                v-if="row.invoiceStatus !== '已开票' && !row.remindStopped"
                type="warning"
                link
                size="small"
                @click.stop="handleRemind(row)"
              >
                催票
              </el-button>
              <el-dropdown trigger="click" @command="(cmd: string) => handleRowMore(cmd, row)">
                <el-button type="info" link size="small" @click.stop>
                  <el-icon><MoreFilled /></el-icon>
                </el-button>
                <template #dropdown>
                  <el-dropdown-menu>
                    <el-dropdown-item v-if="row.applyLink" command="openLink">在飞书中查看审批单</el-dropdown-item>
                    <el-dropdown-item command="delete">
                      <span style="color: #f56c6c">删除记录</span>
                    </el-dropdown-item>
                  </el-dropdown-menu>
                </template>
              </el-dropdown>
            </div>
          </template>
        </el-table-column>
      </el-table>

      <div class="table-footer">
        <el-pagination
          v-model:current-page="query.page"
          v-model:page-size="query.pageSize"
          :total="total"
          :page-sizes="[20, 50, 100]"
          size="small"
          layout="total, sizes, prev, pager, next, jumper"
          @size-change="fetchList"
          @current-change="fetchList"
        />
      </div>
    </div>

    <!-- 右侧滑出抽屉：新增 / 详情编辑 / 一键识别填充 / 快捷催票与回写 -->
    <el-drawer
      v-model="drawerVisible"
      :title="editingId ? `采购进项发票详情 · ${form.applyCode}` : '新增采购进项发票记录'"
      size="640px"
      destroy-on-close
    >
      <el-form :model="form" label-width="102px" size="default">
        <div class="inline-ocr-bar">
          <el-upload
            :auto-upload="false"
            :show-file-list="false"
            accept=".pdf,.png,.jpg,.jpeg,.webp"
            :on-change="handleDialogInlineParse"
          >
            <el-button type="primary" size="small" icon="UploadFilled" :loading="dialogParsing">
              上传发票 PDF / 图片自动填表
            </el-button>
          </el-upload>
          <div class="inline-ocr-meta">
            含税单价：<strong>{{ computedDialogUnitPrice }}</strong>
            <el-tag
              v-if="dialogSellerMatch !== 'UNCHECKED'"
              size="small"
              :type="dialogSellerMatch === 'MATCHED' ? 'success' : 'danger'"
              style="margin-left: 8px"
            >
              户名{{ dialogSellerMatch === 'MATCHED' ? '一致' : '不一致' }}
            </el-tag>
          </div>
        </div>

        <el-divider content-position="left">采购付款单信息</el-divider>
        <el-row :gutter="12">
          <el-col :span="12">
            <el-form-item label="申请编号" required>
              <el-input v-model="form.applyCode" :disabled="Boolean(editingId)" placeholder="如 202601010001" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="申请状态">
              <el-select v-model="form.applyStatus" style="width: 100%">
                <el-option label="已通过" value="已通过" />
                <el-option label="审批中" value="审批中" />
                <el-option label="已拒绝" value="已拒绝" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="发起人">
              <el-input v-model="form.initiatorName" placeholder="如 张三" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="付款金额">
              <el-input-number v-model="form.paymentAmount" :precision="2" :min="0" style="width: 100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="供应商名称1">
              <el-select
                v-model="form.supplierName1"
                filterable
                allow-create
                default-first-option
                clearable
                placeholder="选择或输入新建"
                style="width: 100%"
              >
                <el-option v-for="s in supplierOptions" :key="s.id" :label="s.name" :value="s.name" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="付款主体">
              <el-input v-model="form.paymentEntity" placeholder="如 某某供应链有限公司" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="收款户名">
              <el-input v-model="form.bankAccountName" placeholder="用于核对发票销售方" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="审批发票列">
              <el-select v-model="form.approvalInvoiceTag" style="width: 100%">
                <el-option label="待开票" value="待开票" />
                <el-option label="已开票" value="已开票" />
              </el-select>
            </el-form-item>
          </el-col>
        </el-row>

        <el-divider content-position="left">发票登记信息</el-divider>
        <el-row :gutter="12">
          <el-col :span="12">
            <el-form-item label="发票状态">
              <el-select v-model="form.invoiceStatus" clearable placeholder="未开票留空" style="width: 100%">
                <el-option label="已开票" value="已开票" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="发票类型">
              <el-select v-model="form.invoiceType" clearable style="width: 100%">
                <el-option label="增值税专用发票" value="增值税专用发票" />
                <el-option label="增值税普通发票" value="增值税普通发票" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="发票号码">
              <el-input v-model="form.invoiceNumber" placeholder="20位数电发票号码" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="开票日期">
              <el-input v-model="form.invoiceDate" placeholder="如 2026年11月13日" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="税率">
              <el-select v-model="form.taxRate" filterable allow-create clearable style="width: 100%">
                <el-option label="13%" value="13%" />
                <el-option label="9%" value="9%" />
                <el-option label="6%" value="6%" />
                <el-option label="3%" value="3%" />
                <el-option label="1%" value="1%" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="类目">
              <el-input v-model="form.category" placeholder="如 *服装*内裤" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="数量">
              <el-input-number v-model="form.quantity" :min="0" :precision="2" style="width: 100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="不含税金额">
              <el-input-number v-model="form.amountExclTax" :min="0" :precision="2" style="width: 100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="税额">
              <el-input-number v-model="form.taxAmount" :min="0" :precision="2" style="width: 100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="价税合计">
              <el-input-number v-model="form.totalAmount" :min="0" :precision="2" style="width: 100%" />
            </el-form-item>
          </el-col>
          <el-col :span="24">
            <el-form-item label="发票销售方">
              <el-input v-model="form.sellerNameOnInvoice" placeholder="用于自动核对收款户名" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="评论区传票">
              <el-switch v-model="form.commentHasInvoice" active-text="已传(停催)" inactive-text="未传" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="备注">
              <el-input v-model="form.remark" />
            </el-form-item>
          </el-col>
        </el-row>
      </el-form>

      <template #footer>
        <div style="display: flex; justify-content: space-between; width: 100%">
          <div style="display: flex; gap: 8px">
            <el-button
              v-if="editingId && form.invoiceStatus !== '已开票'"
              type="warning"
              plain
              @click="handleRemindCurrent"
            >
              发送催票
            </el-button>
            <el-button v-if="editingId" type="success" plain @click="handleSyncCurrentBitable">
              回写飞书
            </el-button>
          </div>
          <div style="display: flex; gap: 8px">
            <el-button @click="drawerVisible = false">取消</el-button>
            <el-button type="primary" :loading="saving" @click="handleSave">保存</el-button>
          </div>
        </div>
      </template>
    </el-drawer>

    <!-- 上传发票自动识别弹窗 -->
    <el-dialog v-model="uploadVisible" title="上传发票并自动提取登记" width="520px" destroy-on-close>
      <div style="margin-bottom: 12px; font-size: 13px; color: #606266">
        目标申请编号：<strong>{{ uploadTarget?.applyCode }}</strong>（收款户名：{{ uploadTarget?.bankAccountName || '未填' }}）
      </div>
      <el-form label-width="88px">
        <el-form-item label="发票来源">
          <el-radio-group v-model="uploadSource">
            <el-radio value="COMMENT">评论区上传（优先/停催）</el-radio>
            <el-radio value="ATTACHMENT">审批附件</el-radio>
            <el-radio value="MANUAL">手工补传</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="发票文件">
          <el-upload
            drag
            :auto-upload="false"
            :limit="1"
            accept=".pdf,.png,.jpg,.jpeg,.webp"
            :on-change="onFileChange"
            style="width: 100%"
          >
            <el-icon class="el-icon--upload"><UploadFilled /></el-icon>
            <div class="el-upload__text">拖拽发票 PDF 或图片到此处，或<em>点击选择文件</em></div>
            <template #tip>
              <div class="el-upload__tip">PDF 本地直解析，图片使用 RapidOCR 本地离线识别</div>
            </template>
          </el-upload>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="uploadVisible = false">取消</el-button>
        <el-button type="primary" :loading="uploading" @click="submitUpload">开始识别并回填</el-button>
      </template>
    </el-dialog>

    <!-- 纯本地发票识别测试弹窗（不入库） -->
    <el-dialog v-model="previewVisible" title="本地发票识别测试（PDF 直解析 / RapidOCR 本地识别）" width="660px" destroy-on-close>
      <el-upload
        drag
        :auto-upload="false"
        :show-file-list="false"
        accept=".pdf,.png,.jpg,.jpeg,.webp"
        :on-change="handlePreviewFile"
        v-loading="previewLoading"
        element-loading-text="正在本地识别中..."
      >
        <el-icon class="el-icon--upload"><UploadFilled /></el-icon>
        <div class="el-upload__text">把发票 PDF 或图片（PNG/JPG）拖到这里，或<em>点击选择文件</em></div>
        <template #tip>
          <div class="el-upload__tip">纯本地解析与 RapidOCR 离线识别，不调用大模型、不修改数据库与飞书表格</div>
        </template>
      </el-upload>

      <div v-if="previewResult" style="margin-top: 16px">
        <el-descriptions title="本地提取结果" :column="2" border size="small">
          <el-descriptions-item label="识别引擎">
            <el-tag size="small" :type="previewResult.parseMethod === 'OCR_AI' ? 'primary' : previewResult.parseMethod === 'PDF_TEXT' ? 'success' : 'warning'">
              {{ previewResult.parseMethod === 'OCR_AI' ? 'AI 精提取 (DeepSeek)' : previewResult.parseMethod === 'PDF_TEXT' ? 'PDF 文本直解析' : 'RapidOCR 本地离线' }}
            </el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="发票类型">{{ previewResult.invoiceType || '-' }}</el-descriptions-item>
          <el-descriptions-item label="数电发票号码">{{ previewResult.invoiceNumber || '-' }}</el-descriptions-item>
          <el-descriptions-item label="开票日期">{{ previewResult.invoiceDate || '-' }}</el-descriptions-item>
          <el-descriptions-item label="税率">{{ previewResult.taxRate || '-' }}</el-descriptions-item>
          <el-descriptions-item label="类目">{{ previewResult.category || '-' }}</el-descriptions-item>
          <el-descriptions-item label="购买方名称" :span="2">{{ previewResult.buyerName || '-' }}</el-descriptions-item>
          <el-descriptions-item label="销售方名称" :span="2">{{ previewResult.sellerName || '-' }}</el-descriptions-item>
          <el-descriptions-item label="数量">{{ previewResult.quantity ?? '-' }}</el-descriptions-item>
          <el-descriptions-item label="含税单价(自动)">{{ previewResult.taxIncludedUnitPrice ?? '-' }}</el-descriptions-item>
          <el-descriptions-item label="不含税金额">{{ previewResult.amountExclTax ?? '-' }}</el-descriptions-item>
          <el-descriptions-item label="税额">{{ previewResult.taxAmount ?? '-' }}</el-descriptions-item>
          <el-descriptions-item label="价税合计" :span="2">{{ previewResult.totalAmount ?? '-' }}</el-descriptions-item>
        </el-descriptions>
        <el-collapse v-if="previewResult.rawTextPreview" style="margin-top: 10px">
          <el-collapse-item title="查看原始识别文本" name="raw">
            <pre style="margin: 0; font-size: 12px; white-space: pre-wrap; max-height: 200px; overflow: auto; background: #f5f7fa; padding: 8px">{{ previewResult.rawTextPreview }}</pre>
          </el-collapse-item>
        </el-collapse>
      </div>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { recordsApi, remindersApi, suppliersApi, syncApi } from '@/api';

const route = useRoute();
const loading = ref(false);
const syncing = ref(false);
const exporting = ref(false);
const saving = ref(false);
const batchBusy = ref(false);
const list = ref<any[]>([]);
const total = ref(0);
const supplierOptions = ref<any[]>([]);
const selectedRows = ref<any[]>([]);
const quickTab = ref<'ALL' | 'PENDING' | 'INVOICED' | 'MISMATCH'>('ALL');
const viewMode = ref<'COMPACT' | 'FULL'>('COMPACT');

const optionalCols = [
  { key: 'completedAt', label: '完成时间' },
  { key: 'paymentEntity', label: '付款主体' },
  { key: 'bankAccountName', label: '收款户名' },
  { key: 'approvalInvoiceTag', label: '审批发票列' },
  { key: 'invoiceType', label: '发票类型' },
  { key: 'taxRate', label: '税率' },
  { key: 'category', label: '类目' },
  { key: 'quantity', label: '数量' },
  { key: 'taxIncludedUnitPrice', label: '含税单价(公式)' },
  { key: 'amountExclTax', label: '不含税金额' },
  { key: 'taxAmount', label: '税额' },
];

// 默认精简视图：一屏展示最核心 9 列，零横向滚动负担
const visibleCols = ref<string[]>([]);

function onViewModeChange(mode: any) {
  if (mode === 'FULL') {
    visibleCols.value = optionalCols.map((c) => c.key);
  } else {
    visibleCols.value = [];
  }
}

function showCol(key: string) {
  return visibleCols.value.includes(key);
}

const query = reactive({
  page: 1,
  pageSize: 20,
  keyword: '',
  applyStatus: '已通过',
  invoiceStatus: '',
  initiatorName: '',
  sellerMatchStatus: '',
});

const drawerVisible = ref(false);
const editingId = ref<number | null>(null);
const currentRowRef = ref<any>(null);
const dialogParsing = ref(false);
const form = reactive<any>({});

const uploadVisible = ref(false);
const uploadTarget = ref<any>(null);
const uploadSource = ref('COMMENT');
const selectedFile = ref<File | null>(null);
const uploading = ref(false);

const previewVisible = ref(false);
const previewLoading = ref(false);
const previewResult = ref<any>(null);

const computedDialogUnitPrice = computed(() => {
  const q = Number(form.quantity);
  const t = Number(form.totalAmount);
  if (!Number.isFinite(q) || q <= 0 || !Number.isFinite(t)) return '-';
  return (t / q).toFixed(6);
});

const dialogSellerMatch = computed(() => {
  const norm = (s?: string) => (s || '').replace(/\s+/g, '').replace(/（/g, '(').replace(/）/g, ')').toLowerCase();
  const a = norm(form.bankAccountName);
  const b = norm(form.sellerNameOnInvoice);
  if (!a || !b) return 'UNCHECKED';
  return a === b ? 'MATCHED' : 'MISMATCH';
});

function formatMoney(v: any) {
  if (v === null || v === undefined || v === '') return '-';
  return Number(v).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatDateTime(v: string) {
  if (!v) return '-';
  return new Date(v).toLocaleString('zh-CN', { hour12: false }).slice(0, 16);
}

function applyRouteQuery() {
  const q = route.query;
  query.initiatorName = q.initiatorName ? String(q.initiatorName) : '';
  if (q.invoiceStatus === 'PENDING') {
    quickTab.value = 'PENDING';
    query.invoiceStatus = 'PENDING';
    query.sellerMatchStatus = '';
  } else if (q.invoiceStatus === '已开票') {
    quickTab.value = 'INVOICED';
    query.invoiceStatus = '已开票';
    query.sellerMatchStatus = '';
  } else if (q.sellerMatchStatus === 'MISMATCH') {
    quickTab.value = 'MISMATCH';
    query.invoiceStatus = '';
    query.sellerMatchStatus = 'MISMATCH';
  } else {
    quickTab.value = 'ALL';
    query.invoiceStatus = '';
    query.sellerMatchStatus = '';
  }
}

function onQuickTabChange(val: any) {
  query.page = 1;
  query.invoiceStatus = '';
  query.sellerMatchStatus = '';
  if (val === 'PENDING') query.invoiceStatus = 'PENDING';
  else if (val === 'INVOICED') query.invoiceStatus = '已开票';
  else if (val === 'MISMATCH') query.sellerMatchStatus = 'MISMATCH';
  fetchList();
}

function onSelectionChange(rows: any[]) {
  selectedRows.value = rows;
}

async function fetchList() {
  loading.value = true;
  try {
    const res: any = await recordsApi.list(query);
    list.value = res.data.items;
    total.value = res.data.total;
  } finally {
    loading.value = false;
  }
}

async function fetchSuppliers() {
  const res: any = await suppliersApi.list();
  supplierOptions.value = res.data || [];
}

function handleSearch() {
  query.page = 1;
  fetchList();
}

function handleReset() {
  query.keyword = '';
  query.applyStatus = '已通过';
  query.invoiceStatus = '';
  query.initiatorName = '';
  query.sellerMatchStatus = '';
  quickTab.value = 'ALL';
  query.page = 1;
  fetchList();
}

function openCreateDrawer() {
  editingId.value = null;
  currentRowRef.value = null;
  Object.assign(form, {
    applyCode: '',
    applyStatus: '已通过',
    initiatorName: '',
    paymentAmount: 0,
    supplierName1: '',
    paymentEntity: '',
    bankAccountName: '',
    approvalInvoiceTag: '待开票',
    invoiceStatus: '',
    invoiceType: '',
    invoiceNumber: '',
    invoiceDate: '',
    taxRate: '13%',
    category: '',
    quantity: undefined,
    amountExclTax: undefined,
    taxAmount: undefined,
    totalAmount: undefined,
    sellerNameOnInvoice: '',
    commentHasInvoice: false,
    remark: '',
  });
  drawerVisible.value = true;
}

function openEditDrawer(row: any) {
  editingId.value = row.id;
  currentRowRef.value = row;
  Object.assign(form, {
    applyCode: row.applyCode,
    applyStatus: row.applyStatus,
    initiatorName: row.initiatorName,
    paymentAmount: Number(row.paymentAmount || 0),
    supplierName1: row.supplierName1 || '',
    paymentEntity: row.paymentEntity || '',
    bankAccountName: row.bankAccountName || '',
    approvalInvoiceTag: row.approvalInvoiceTag || '待开票',
    invoiceStatus: row.invoiceStatus || '',
    invoiceType: row.invoiceType || '',
    invoiceNumber: row.invoiceNumber || '',
    invoiceDate: row.invoiceDate || '',
    taxRate: row.taxRate || '',
    category: row.category || '',
    quantity: row.quantity !== null ? Number(row.quantity) : undefined,
    amountExclTax: row.amountExclTax !== null ? Number(row.amountExclTax) : undefined,
    taxAmount: row.taxAmount !== null ? Number(row.taxAmount) : undefined,
    totalAmount: row.totalAmount !== null ? Number(row.totalAmount) : undefined,
    sellerNameOnInvoice: row.sellerNameOnInvoice || '',
    commentHasInvoice: Boolean(row.commentHasInvoice),
    remark: row.remark || '',
  });
  drawerVisible.value = true;
}

function handleRowMore(cmd: string, row: any) {
  if (cmd === 'sync') handleSyncBitable(row);
  else if (cmd === 'openLink' && row.applyLink) window.open(row.applyLink, '_blank');
  else if (cmd === 'delete') handleDelete(row);
}

async function handleDialogInlineParse(file: any) {
  if (!file?.raw) return;
  dialogParsing.value = true;
  try {
    const res: any = await recordsApi.parsePreview(file.raw);
    const p = res.data || {};
    form.invoiceStatus = '已开票';
    if (p.invoiceType) form.invoiceType = p.invoiceType;
    if (p.invoiceNumber) form.invoiceNumber = p.invoiceNumber;
    if (p.invoiceDate) form.invoiceDate = p.invoiceDate;
    if (p.taxRate) form.taxRate = p.taxRate;
    if (p.category) form.category = p.category;
    if (p.quantity !== null && p.quantity !== undefined) form.quantity = Number(p.quantity);
    if (p.amountExclTax !== null && p.amountExclTax !== undefined) form.amountExclTax = Number(p.amountExclTax);
    if (p.taxAmount !== null && p.taxAmount !== undefined) form.taxAmount = Number(p.taxAmount);
    if (p.totalAmount !== null && p.totalAmount !== undefined) form.totalAmount = Number(p.totalAmount);
    if (p.sellerName) form.sellerNameOnInvoice = p.sellerName;
    if (!form.paymentEntity && p.buyerName) form.paymentEntity = p.buyerName;
    ElMessage.success('已识别并自动填充表单字段，请核对后点保存');
  } finally {
    dialogParsing.value = false;
  }
}

async function handleSave() {
  if (!form.applyCode) {
    ElMessage.warning('请填写申请编号');
    return;
  }
  saving.value = true;
  try {
    if (editingId.value) {
      await recordsApi.update(editingId.value, form);
      ElMessage.success('更新成功');
    } else {
      await recordsApi.create(form);
      ElMessage.success('新增成功');
    }
    drawerVisible.value = false;
    await Promise.all([fetchList(), fetchSuppliers()]);
  } finally {
    saving.value = false;
  }
}

async function handleRemindCurrent() {
  if (currentRowRef.value) await handleRemind(currentRowRef.value);
}

async function handleSyncCurrentBitable() {
  if (currentRowRef.value) await handleSyncBitable(currentRowRef.value);
}

function openUploadDialog(row: any) {
  uploadTarget.value = row;
  uploadSource.value = 'COMMENT';
  selectedFile.value = null;
  uploadVisible.value = true;
}

function onFileChange(file: any) {
  selectedFile.value = file.raw;
}

async function submitUpload() {
  if (!selectedFile.value || !uploadTarget.value) {
    ElMessage.warning('请先选择发票文件');
    return;
  }
  uploading.value = true;
  try {
    const res: any = await recordsApi.uploadInvoice(uploadTarget.value.id, selectedFile.value, uploadSource.value);
    ElMessage.success(res.message || '识别成功');
    uploadVisible.value = false;
    await fetchList();
  } finally {
    uploading.value = false;
  }
}

function openPreviewParseDialog() {
  previewResult.value = null;
  previewVisible.value = true;
}

async function handlePreviewFile(file: any) {
  if (!file?.raw) return;
  previewLoading.value = true;
  try {
    const res: any = await recordsApi.parsePreview(file.raw);
    previewResult.value = res.data;
    ElMessage.success('本地识别完成');
  } finally {
    previewLoading.value = false;
  }
}

async function handleSyncFeishu(scope: 'SYNC_ONLY' | 'SYNC_AND_WRITEBACK' = 'SYNC_ONLY') {
  syncing.value = true;
  try {
    const res: any = await syncApi.run(scope);
    ElMessage.success(res.message || '同步完成');
    await Promise.all([fetchList(), fetchSuppliers()]);
  } finally {
    syncing.value = false;
  }
}

async function handleSyncBitable(row: any) {
  const res: any = await recordsApi.syncBitable(row.id);
  ElMessage.success(res.message || '已触发回写');
  await fetchList();
}

async function handleRemind(row: any) {
  await ElMessageBox.confirm(`确认向发起人「${row.initiatorName}」发送催票提醒（申请编号 ${row.applyCode}）？`, '发送催票提醒', {
    type: 'warning',
  });
  const res: any = await recordsApi.remind(row.id);
  ElMessage.success(res.message || '催票已发送');
  await fetchList();
}

async function handleBatchRemind() {
  const targets = selectedRows.value.filter((r) => r.invoiceStatus !== '已开票' && !r.remindStopped);
  if (!targets.length) {
    ElMessage.warning('选中记录中没有未开票待催办单据');
    return;
  }
  await ElMessageBox.confirm(
    `将按发起人自动合并（每人只发 1 条汇总卡片），确认对选中的 ${targets.length} 条未开票单据发送催票？`,
    '批量合并催票',
    { type: 'warning' }
  );
  batchBusy.value = true;
  try {
    const res: any = await remindersApi.sendSelected(targets.map((r) => r.id));
    ElMessage.success(res.message || '批量合并催票完成');
    await fetchList();
  } finally {
    batchBusy.value = false;
  }
}

async function handleBatchSyncBitable() {
  const hasSelected = selectedRows.value.length > 0;
  const confirmMsg = hasSelected
    ? `确认将选中的 ${selectedRows.value.length} 条记录批量回填到飞书多维表格？`
    : '未勾选具体行，将自动把所有「已开票且户名一致」以及「未开票但有供应商名称1」的待回填记录批量回填到飞书多维表格，确认执行？';
  await ElMessageBox.confirm(confirmMsg, '批量回填确认', { type: 'warning' });
  batchBusy.value = true;
  try {
    const ids = hasSelected ? selectedRows.value.map((r) => r.id) : undefined;
    const res: any = await recordsApi.batchSyncBitable(ids);
    ElMessage.success(res.message || '批量回填完成');
    await fetchList();
  } finally {
    batchBusy.value = false;
  }
}

async function handleDelete(row: any) {
  await ElMessageBox.confirm(`确认删除申请编号「${row.applyCode}」？`, '删除确认', { type: 'warning' });
  await recordsApi.remove(row.id);
  ElMessage.success('已删除');
  await fetchList();
}

async function handleExport() {
  exporting.value = true;
  try {
    const resp: any = await recordsApi.exportExcel(query);
    const blob = new Blob([resp.data], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `采购进项发票登记表_${new Date().toISOString().slice(0, 10)}.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
  } finally {
    exporting.value = false;
  }
}

watch(
  () => route.query,
  () => {
    if (route.path === '/invoices') {
      applyRouteQuery();
      fetchList();
    }
  }
);

onMounted(() => {
  applyRouteQuery();
  fetchList();
  fetchSuppliers();
});
</script>

<style scoped>
.invoice-page {
  height: calc(100vh - 112px);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.top-filter-bar {
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex-shrink: 0;
}

.filter-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}

.search-inputs {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.toolbar-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid #f0f2f5;
}

.toolbar-left,
.toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.selected-tip {
  font-size: 12px;
  color: #409eff;
  font-weight: 500;
}

.dblclick-hint {
  font-size: 12px;
  color: #909399;
}

.table-card {
  flex: 1;
  min-height: 0;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
}

.table-footer {
  display: flex;
  justify-content: flex-end;
  padding-top: 10px;
  flex-shrink: 0;
}

.code-link {
  color: #409eff;
  text-decoration: none;
}

.code-link:hover {
  text-decoration: underline;
}

.row-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}

.inline-ocr-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  background: #f5f7fa;
  border: 1px dashed #dcdfe6;
  border-radius: 4px;
  padding: 10px 14px;
  margin-bottom: 12px;
  flex-wrap: wrap;
  gap: 10px;
}

.inline-ocr-meta {
  font-size: 12px;
  color: #606266;
}
</style>
