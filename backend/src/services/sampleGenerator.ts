import * as XLSX from 'xlsx';
import { ChannelCode } from '../types/sop';
import { CarryOverInput } from './reconciliationEngine';

export interface SampleDataset {
  orderRows: Record<string, any>[];
  fundRows: Record<string, any>[];
  settlementRows: Record<string, any>[];
  prevCarryOver: CarryOverInput[];
}

function prevMonthPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number);
  if (!y || !m) return '2026-09';
  const prevM = m === 1 ? 12 : m - 1;
  const prevY = m === 1 ? y - 1 : y;
  return `${prevY}-${String(prevM).padStart(2, '0')}`;
}

function nextMonthPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number);
  if (!y || !m) return '2026-11';
  const nextM = m === 12 ? 1 : m + 1;
  const nextY = m === 12 ? y + 1 : y;
  return `${nextY}-${String(nextM).padStart(2, '0')}`;
}

/**
 * 生成严格贴合 SOP 字段与典型业务场景的三渠道测试数据集
 * 覆盖：当月收款一致、上月遗留本月回款闭环、收款不一致异常、当月订单关闭、当月已发货未收款、当月未发货
 */
export function buildSampleDataset(channel: ChannelCode, period = '2026-10'): SampleDataset {
  const prev = prevMonthPeriod(period);
  const next = nextMonthPeriod(period);
  const prevMonthNum = Number(prev.split('-')[1]);

  if (channel === 'YOUZAN') {
    return {
      prevCarryOver: [
        {
          originPeriod: prev,
          orderNo: 'E202609280001',
          orderStatus: '交易成功',
          orderCreatedAt: `${prev}-28 14:20:00`,
          shippedAt: `${prev}-29 10:15:00`,
          completedAt: `${period}-02 09:30:00`,
          orderAmount: 299.0,
          lastRemark: `${prevMonthNum}月订单发货未收款`,
        },
        {
          originPeriod: prev,
          orderNo: 'E202609290002',
          orderStatus: '已发货',
          orderCreatedAt: `${prev}-29 18:10:00`,
          shippedAt: `${prev}-30 11:00:00`,
          completedAt: null,
          orderAmount: 158.0,
          lastRemark: `${prevMonthNum}月订单发货未收款`,
        },
      ],
      orderRows: [
        {
          订单号: 'E202610050001',
          订单状态: '交易成功',
          订单创建时间: `${period}-05 10:12:00`,
          交易成功时间: `${period}-09 16:00:00`,
          订单发货时间: `${period}-05 15:30:00`,
          订单实付金额: '498.00',
        },
        {
          订单号: 'E202610080002',
          订单状态: '交易成功',
          订单创建时间: `${period}-08 11:22:00`,
          交易成功时间: `${period}-12 18:45:00`,
          订单发货时间: `${period}-08 17:00:00`,
          订单实付金额: '320.00',
        },
        {
          订单号: 'E202610120003',
          订单状态: '交易成功',
          订单创建时间: `${period}-12 09:05:00`,
          交易成功时间: `${period}-16 14:20:00`,
          订单发货时间: `${period}-12 16:40:00`,
          订单实付金额: '260.00',
        },
        {
          订单号: 'E202610180004',
          订单状态: '交易关闭',
          订单创建时间: `${period}-18 13:10:00`,
          交易成功时间: '',
          订单发货时间: '',
          订单实付金额: '189.00',
        },
        {
          订单号: 'E202610290005',
          订单状态: '已发货',
          订单创建时间: `${period}-29 09:40:00`,
          交易成功时间: '',
          订单发货时间: `${period}-29 16:20:00`,
          订单实付金额: '540.00',
        },
        {
          订单号: 'E202610310006',
          订单状态: '待发货',
          订单创建时间: `${period}-31 21:30:00`,
          交易成功时间: '',
          订单发货时间: `${next}-01 10:00:00`,
          订单实付金额: '215.00',
        },
      ],
      fundRows: [
        {
          业务单号: 'E202609280001',
          类型: '订单入账',
          备注: '上月发货本月结算入账',
          收入: '299.00',
          支出: '0.00',
          入账时间: `${period}-02 09:35:00`,
        },
        {
          业务单号: 'E202610050001',
          类型: '订单入账',
          备注: '普通订单入账',
          收入: '498.00',
          支出: '0.00',
          入账时间: `${period}-09 16:05:00`,
        },
        {
          业务单号: 'E202610080002',
          类型: '订单入账',
          备注: '普通订单入账',
          收入: '320.00',
          支出: '0.00',
          入账时间: `${period}-12 18:50:00`,
        },
        {
          业务单号: 'E202610120003',
          类型: '订单入账',
          备注: '部分退款差额演示',
          收入: '240.00',
          支出: '0.00',
          入账时间: `${period}-16 14:25:00`,
        },
        {
          业务单号: 'FEE20261001',
          类型: '交易手续费',
          备注: '有赞支付通道费',
          收入: '0.00',
          支出: '12.60',
          入账时间: `${period}-20 00:00:00`,
        },
        {
          业务单号: 'WD20261030',
          类型: '提现',
          备注: '提现至对公账户',
          收入: '0.00',
          支出: '1000.00',
          入账时间: `${period}-30 10:00:00`,
        },
      ],
      settlementRows: [],
    };
  }

  if (channel === 'KUAISHOU') {
    return {
      prevCarryOver: [
        {
          originPeriod: prev,
          orderNo: 'KS202609270001',
          orderStatus: '交易成功',
          orderCreatedAt: `${prev}-27 11:00:00`,
          shippedAt: `${prev}-28 09:00:00`,
          completedAt: `${period}-03 14:00:00`,
          orderAmount: 300.0,
          lastRemark: `${prevMonthNum}月已发货未收款`,
        },
      ],
      orderRows: [
        {
          订单号: 'KS202610040001',
          订单状态: '交易成功',
          下单时间: `${period}-04 10:00:00`,
          发货时间: `${period}-04 15:00:00`,
          交易成功时间: `${period}-10 12:00:00`,
          实付款: '500.00',
        },
        {
          订单号: 'KS202610100002',
          订单状态: '交易成功',
          下单时间: `${period}-10 14:30:00`,
          发货时间: `${period}-11 09:20:00`,
          交易成功时间: `${period}-15 19:00:00`,
          实付款: '400.00',
        },
        {
          订单号: 'KS202610150003',
          订单状态: '已关闭',
          下单时间: `${period}-15 16:00:00`,
          发货时间: '',
          交易成功时间: '',
          实付款: '199.00',
        },
        {
          订单号: 'KS202610280004',
          订单状态: '已发货',
          下单时间: `${period}-28 19:20:00`,
          发货时间: `${period}-29 10:30:00`,
          交易成功时间: '',
          实付款: '620.00',
        },
        {
          订单号: 'KS202610310005',
          订单状态: '待发货',
          下单时间: `${period}-31 22:15:00`,
          发货时间: `${next}-01 11:00:00`,
          交易成功时间: '',
          实付款: '280.00',
        },
      ],
      fundRows: [
        {
          订单号: 'KS202609270001',
          动账类型: '交易结算',
          描述: '快手小店交易结算-订单KS202609270001',
          发生额: '264.00',
          交易时间: `${period}-03 14:10:00`,
        },
        {
          订单号: 'KS202610040001',
          动账类型: '交易结算',
          描述: '快手小店交易结算-订单KS202610040001',
          发生额: '440.00',
          交易时间: `${period}-10 12:10:00`,
        },
        {
          订单号: 'KS202610100002',
          动账类型: '交易结算',
          描述: '快手小店交易结算-订单KS202610100002',
          发生额: '310.00',
          交易时间: `${period}-15 19:10:00`,
        },
        {
          订单号: 'KSAD20261020',
          动账类型: '推广扣款',
          描述: '磁力金牛推广费-10月账单',
          发生额: '-120.00',
          交易时间: `${period}-20 08:00:00`,
        },
      ],
      settlementRows: [
        {
          订单号: 'KS202609270001',
          '技术服务费(元)': '15.00',
          '达人佣金(元)': '21.00',
          '订单退款(元)': '0.00',
          '结算金额(元)': '264.00',
          结算时间: `${period}-03 14:10:00`,
        },
        {
          订单号: 'KS202610040001',
          '技术服务费(元)': '25.00',
          '达人佣金(元)': '35.00',
          '订单退款(元)': '0.00',
          '结算金额(元)': '440.00',
          结算时间: `${period}-10 12:10:00`,
        },
        {
          订单号: 'KS202610100002',
          '技术服务费(元)': '20.00',
          '达人佣金(元)': '28.00',
          '订单退款(元)': '30.00',
          '结算金额(元)': '322.00', // 与资金310有12元差异，触发异常演示
          结算时间: `${period}-15 19:10:00`,
        },
      ],
    };
  }

  // XIAOHONGSHU
  return {
    prevCarryOver: [
      {
        originPeriod: prev,
        orderNo: 'P202609290001',
        orderStatus: '已完成',
        orderCreatedAt: `${prev}-29 10:00:00`,
        shippedAt: `${prev}-29 16:00:00`,
        completedAt: `${period}-04 11:00:00`,
        orderAmount: 360.0,
        lastRemark: `${prevMonthNum}月已发货未收款`,
      },
    ],
    orderRows: [
      {
        订单号: 'P202610060001',
        订单状态: '已完成',
        下单时间: `${period}-06 09:30:00`,
        订单发货时间: `${period}-06 16:00:00`,
        订单完成时间: `${period}-11 10:00:00`,
        '商家应收金额(元)': '420.00',
      },
      {
        订单号: 'P202610140002',
        订单状态: '已完成',
        下单时间: `${period}-14 15:20:00`,
        订单发货时间: `${period}-15 09:00:00`,
        订单完成时间: `${period}-19 18:00:00`,
        '商家应收金额(元)': '280.00',
      },
      {
        订单号: 'P202610180003',
        订单状态: '已关闭',
        下单时间: `${period}-18 11:10:00`,
        订单发货时间: '',
        订单完成时间: '',
        '商家应收金额(元)': '150.00',
      },
      {
        订单号: 'P202610280004',
        订单状态: '已发货',
        下单时间: `${period}-28 13:00:00`,
        订单发货时间: `${period}-28 18:00:00`,
        订单完成时间: '',
        '商家应收金额(元)': '510.00',
      },
      {
        订单号: 'P202610310005',
        订单状态: '待发货',
        下单时间: `${period}-31 23:00:00`,
        订单发货时间: `${next}-01 09:30:00`,
        订单完成时间: '',
        '商家应收金额(元)': '190.00',
      },
    ],
    fundRows: [
      {
        业务单号: 'P202609290001',
        交易类型描述: '结算入账',
        备注: '结算入账-订单号P202609290001',
        '收入（元）': '306.00',
        '支出（元）': '0.00',
        创建时间: `${period}-04 11:10:00`,
      },
      {
        业务单号: 'P202610060001',
        交易类型描述: '结算入账',
        备注: '结算入账-订单号P202610060001',
        '收入（元）': '357.00',
        '支出（元）': '0.00',
        创建时间: `${period}-11 10:15:00`,
      },
      {
        业务单号: 'P202610140002',
        交易类型描述: '结算入账',
        备注: '结算入账-订单号P202610140002',
        '收入（元）': '230.00',
        '支出（元）': '0.00',
        创建时间: `${period}-19 18:10:00`,
      },
      {
        业务单号: 'XHSFEE202610',
        交易类型描述: '结算入账',
        备注: '运费宝-订单号XHSFEE202610',
        '收入（元）': '0.00',
        '支出（元）': '38.50',
        创建时间: `${period}-25 00:00:00`,
      },
    ],
    settlementRows: [
      {
        订单号: 'P202609290001',
        平台佣金: '-18.00',
        买手佣金: '-36.00',
        结算金额: '306.00',
        结算时间: `${period}-04 11:10:00`,
      },
      {
        订单号: 'P202610060001',
        平台佣金: '-21.00',
        买手佣金: '-42.00',
        结算金额: '357.00',
        结算时间: `${period}-11 10:15:00`,
      },
      {
        订单号: 'P202610140002',
        平台佣金: '-14.00',
        买手佣金: '-28.00',
        结算金额: '238.00', // 与实收230相差8元，触发差异演示
        结算时间: `${period}-19 18:10:00`,
      },
    ],
  };
}

export function generateSampleExcelBuffer(
  channel: ChannelCode,
  fileType: 'ORDER' | 'FUND' | 'SETTLEMENT',
  period = '2026-10'
): { buffer: Buffer; fileName: string } {
  const sample = buildSampleDataset(channel, period);
  const monthNum = Number(period.split('-')[1]) || 10;
  const channelLabel =
    channel === 'YOUZAN' ? '有赞' : channel === 'KUAISHOU' ? '快手' : '小红书';

  let rows: Record<string, any>[] = [];
  let sheetName = 'Sheet1';
  let fileName = '';

  if (fileType === 'ORDER') {
    rows = sample.orderRows;
    sheetName = `${monthNum}月${channelLabel}订单明细`;
    fileName = `${monthNum}月${channelLabel}订单明细.xlsx`;
  } else if (fileType === 'FUND') {
    rows = sample.fundRows;
    sheetName = '资金明细';
    fileName = `${monthNum}月${channelLabel}资金明细.xlsx`;
  } else {
    rows = sample.settlementRows;
    sheetName = '结算明细';
    fileName = `${monthNum}月${channelLabel}结算明细.xlsx`;
  }

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  return { buffer, fileName };
}
