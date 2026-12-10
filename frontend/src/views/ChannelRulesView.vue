<template>
  <div class="app-container">
    <div class="ruoyi-card">
      <div class="ruoyi-toolbar">
        <div class="section-title" style="margin-bottom: 0">各电商渠道字段映射与核算规则配置</div>
        <div class="ruoyi-toolbar-right">
          <el-button type="primary" :loading="saving" @click="saveCurrentRule">保存当前渠道规则</el-button>
          <el-button @click="resetCurrentRule">恢复 SOP 默认配置</el-button>
        </div>
      </div>

      <el-tabs v-model="activeChannel" type="card">
        <el-tab-pane v-for="rule in rules" :key="rule.channel" :label="rule.channelName" :name="rule.channel">
          <el-form label-width="170px" style="max-width: 900px; margin-top: 12px">
            <el-divider content-position="left">基础核算规则</el-divider>

            <el-form-item label="货款收款匹配关键字">
              <el-input v-model="rule.fundMatchKeyword" placeholder="例如：订单入账 / 快手小店交易结算 / 订单结算" />
              <div class="form-tip">执行勾稽时，仅汇总资金归类包含该关键字的入账金额参与【发货v收款】收款匹配。</div>
            </el-form-item>

            <el-form-item label="差异容差阈值(元)">
              <el-input-number v-model="rule.diffTolerance" :min="0" :max="10" :step="0.01" :precision="2" />
              <div class="form-tip">当 |费用差异| ≤ 容差时判定为「收款一致」，SOP 默认严格为 0.00。</div>
            </el-form-item>

            <el-form-item label="判定订单关闭关键词">
              <el-input
                :model-value="(rule.closedStatusKeywords || []).join(',')"
                placeholder="多个关键词用英文逗号分隔"
                @update:model-value="(v: string) => (rule.closedStatusKeywords = splitCsv(v))"
              />
            </el-form-item>

            <el-form-item label="上月遗留仍未匹配清理">
              <el-switch v-model="rule.removeUnmatchedCarry" />
              <span class="form-tip" style="margin-left: 10px">
                对应有赞 SOP 规则⑤：上月备注非空且本月匹配收款仍为 #N/A 时自动标记清理
              </span>
            </el-form-item>

            <el-divider content-position="left">导入表头字段映射（多个候选列名用英文逗号分隔）</el-divider>

            <el-row :gutter="16">
              <el-col :span="12">
                <el-form-item label="订单表 - 订单号">
                  <el-input
                    :model-value="joinCsv(rule.orderFieldMap.orderNo)"
                    @update:model-value="(v: string) => (rule.orderFieldMap.orderNo = splitCsv(v))"
                  />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="订单表 - 实付/应收">
                  <el-input
                    :model-value="joinCsv(rule.orderFieldMap.paidAmount)"
                    @update:model-value="(v: string) => (rule.orderFieldMap.paidAmount = splitCsv(v))"
                  />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="订单表 - 订单状态">
                  <el-input
                    :model-value="joinCsv(rule.orderFieldMap.orderStatus)"
                    @update:model-value="(v: string) => (rule.orderFieldMap.orderStatus = splitCsv(v))"
                  />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="订单表 - 发货时间">
                  <el-input
                    :model-value="joinCsv(rule.orderFieldMap.shippedAt)"
                    @update:model-value="(v: string) => (rule.orderFieldMap.shippedAt = splitCsv(v))"
                  />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="资金表 - 业务/订单号">
                  <el-input
                    :model-value="joinCsv(rule.fundFieldMap.orderNo)"
                    @update:model-value="(v: string) => (rule.fundFieldMap.orderNo = splitCsv(v))"
                  />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="资金表 - 收入/发生额">
                  <el-input
                    :model-value="joinCsv(rule.fundFieldMap.incomeAmount)"
                    @update:model-value="(v: string) => (rule.fundFieldMap.incomeAmount = splitCsv(v))"
                  />
                </el-form-item>
              </el-col>
              <el-col v-if="rule.channel !== 'YOUZAN'" :span="12">
                <el-form-item label="结算表 - 平台费/佣金">
                  <el-input
                    :model-value="joinCsv(rule.settlementFieldMap.platformFee)"
                    @update:model-value="(v: string) => (rule.settlementFieldMap.platformFee = splitCsv(v))"
                  />
                </el-form-item>
              </el-col>
              <el-col v-if="rule.channel !== 'YOUZAN'" :span="12">
                <el-form-item label="结算表 - 达人/买手佣金">
                  <el-input
                    :model-value="joinCsv(rule.settlementFieldMap.influencerFee)"
                    @update:model-value="(v: string) => (rule.settlementFieldMap.influencerFee = splitCsv(v))"
                  />
                </el-form-item>
              </el-col>
            </el-row>

            <el-divider content-position="left">SOP 标准备注模板（{M}=当前核算月，{PM}=订单归属月）</el-divider>

            <el-row :gutter="16">
              <el-col :span="12">
                <el-form-item label="本月收款一致">
                  <el-input v-model="rule.remarkTemplates.matchedCurrent" />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="上月遗留收款一致">
                  <el-input v-model="rule.remarkTemplates.matchedPrev" />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="收款不一致">
                  <el-input v-model="rule.remarkTemplates.mismatchCurrent" />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="订单关闭">
                  <el-input v-model="rule.remarkTemplates.closed" />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="已发货未收款">
                  <el-input v-model="rule.remarkTemplates.shippedUnpaid" />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="未发货">
                  <el-input v-model="rule.remarkTemplates.unshipped" />
                </el-form-item>
              </el-col>
            </el-row>
          </el-form>
        </el-tab-pane>
      </el-tabs>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { listChannelRules, resetChannelRule, updateChannelRule } from '@/api/reconciliation';
import type { ChannelCode, ChannelRuleConfig } from '@/types';

const rules = ref<ChannelRuleConfig[]>([]);
const activeChannel = ref<ChannelCode>('YOUZAN');
const saving = ref(false);

function joinCsv(arr?: string[]) {
  return (arr || []).join(',');
}

function splitCsv(str: string) {
  return str
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function fetchRules() {
  const res = await listChannelRules();
  rules.value = (res.data || []).map((r) => ({
    ...r,
    diffTolerance: Number(r.diffTolerance || 0),
  }));
}

async function saveCurrentRule() {
  const current = rules.value.find((r) => r.channel === activeChannel.value);
  if (!current) return;
  saving.value = true;
  try {
    await updateChannelRule(current.channel, current);
    ElMessage.success(`${current.channelName}规则已保存`);
  } finally {
    saving.value = false;
  }
}

async function resetCurrentRule() {
  await ElMessageBox.confirm('确定将当前渠道字段映射与核算规则恢复为 SOP 默认值吗？', '恢复默认', {
    type: 'warning',
  });
  await resetChannelRule(activeChannel.value);
  ElMessage.success('已恢复为 SOP 默认配置');
  await fetchRules();
}

onMounted(fetchRules);
</script>

<style scoped lang="scss">
.form-tip {
  font-size: 12px;
  color: #909399;
  line-height: 1.5;
  margin-top: 4px;
}
</style>
