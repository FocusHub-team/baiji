import { ImapFlow } from 'imapflow';

export interface ImapConfigInput {
  imapHost: string;
  imapPort: number;
  email: string;
  authCode: string;
}

export interface EmailPreviewItem {
  uid: number;
  date: string;
  from: string;
  subject: string;
  snippet: string;
  extractedCode: string | null;
}

/**
 * 解码简单的 Quoted-Printable / Base64 邮件正文片段，提取纯文本
 */
function extractReadableText(rawSource: string): string {
  // 去掉邮件头，仅关注主体部分（同时保留 Subject 以便匹配关键字）
  const normalized = rawSource.replace(/\r\n/g, '\n');
  let text = normalized;

  // 如果包含 base64 编码段，尝试解码 UTF-8 文本块
  const base64Blocks = normalized.match(
    /Content-Transfer-Encoding:\s*base64[\s\S]*?\n\n([A-Za-z0-9+/=\n]+)/gi
  );
  if (base64Blocks && base64Blocks.length > 0) {
    const decodedParts: string[] = [];
    for (const block of base64Blocks) {
      const idx = block.indexOf('\n\n');
      if (idx === -1) continue;
      const b64 = block
        .slice(idx + 2)
        .split(/\n--/)[0]
        .replace(/\s+/g, '');
      try {
        const buf = Buffer.from(b64, 'base64').toString('utf8');
        if (buf.trim()) decodedParts.push(buf);
      } catch {
        // ignore decode error
      }
    }
    if (decodedParts.length > 0) {
      text = decodedParts.join('\n');
    }
  }

  // 去掉 HTML 标签与多余空白
  return text
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 从短信转发文本中智能提取 4~6 位数字验证码（或快手提取码）
 */
export function extractVerificationCode(text: string): string | null {
  if (!text) return null;

  // 1. 优先匹配“验证码/提取码/校验码/动态码”附近的 4~8 位数字或字母数字码（兼容快手字母数字码如 e195）
  const keywordPatterns = [
    /(?:验证码|校验码|动态码|登录码|安全码|提取码|口令)[是为：:\s\[\]【】]*([A-Za-z0-9]{4,8})/,
    /([0-9]{4,6})[\s，,。]*?(?:是您的|为您的)?(?:验证码|校验码|动态码|提取码)/,
    /code[\s:is]*([A-Za-z0-9]{4,8})/i,
  ];

  for (const pat of keywordPatterns) {
    const m = text.match(pat);
    if (m?.[1]) return m[1];
  }

  // 2. 兜底匹配独立的 6 位或 4 位数字（排除常见年份 2024/2025/2026 和手机号片段）
  const fallback = text.match(/(?<!\d)(?!202[0-9]\d{0,2})(\d{6}|\d{4})(?!\d)/);
  return fallback?.[1] || null;
}

function createClient(config: ImapConfigInput): ImapFlow {
  return new ImapFlow({
    host: config.imapHost || 'imap.qq.com',
    port: Number(config.imapPort) || 993,
    secure: true,
    auth: {
      user: config.email,
      pass: config.authCode,
    },
    logger: false,
  });
}

/**
 * 测试 QQ 邮箱 IMAP 连通性，并返回收件箱最近 8 封邮件预览（含自动识别出的验证码）
 */
export async function testImapConnection(config: ImapConfigInput): Promise<{
  ok: boolean;
  totalMessages: number;
  recentMessages: EmailPreviewItem[];
}> {
  const client = createClient(config);
  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  try {
    const totalMessages = (client.mailbox && typeof client.mailbox === 'object' ? client.mailbox.exists : 0) || 0;
    const recentMessages: EmailPreviewItem[] = [];

    if (totalMessages > 0) {
      const startSeq = Math.max(1, totalMessages - 7);
      for await (const msg of client.fetch(`${startSeq}:${totalMessages}`, {
        uid: true,
        envelope: true,
        source: true,
      })) {
        const subject = msg.envelope?.subject || '(无主题)';
        const fromAddr = msg.envelope?.from?.[0];
        const from = fromAddr ? `${fromAddr.name || ''} <${fromAddr.address || ''}>`.trim() : '';
        const date = msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : '';
        const raw = msg.source ? msg.source.toString('utf8') : '';
        const bodyText = extractReadableText(raw);
        const combined = `${subject} ${bodyText}`;
        const extractedCode = extractVerificationCode(combined);

        recentMessages.push({
          uid: msg.uid,
          date,
          from,
          subject,
          snippet: bodyText.slice(0, 160),
          extractedCode,
        });
      }
    }

    recentMessages.reverse();
    return { ok: true, totalMessages, recentMessages };
  } finally {
    lock.release();
    await client.logout().catch(() => {});
  }
}

/**
 * 轮询 QQ 邮箱，等待并提取指定平台最新转发的短信验证码 / 文件提取码
 */
export async function pollLatestVerificationCode(
  config: ImapConfigInput,
  options: {
    platformKeywords: string[];
    sinceDate: Date;
    timeoutMs?: number;
    pollIntervalMs?: number;
    onPoll?: (attempt: number) => void;
    /** 必须命中的词（任一即可）。取「文件提取码」时传 ['提取码']，
     *  避免把同一平台的登录短信验证码当成文件密码（曾导致解密失败 "The password is incorrect"）。 */
    mustInclude?: string[];
  }
): Promise<{ code: string; subject: string; snippet: string; date: string }> {
  const timeoutMs = options.timeoutMs ?? 90_000;
  const pollIntervalMs = options.pollIntervalMs ?? 3_500;
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  // 允许 15 秒时钟偏差
  const minTimestamp = options.sinceDate.getTime() - 15_000;

  while (Date.now() < deadline) {
    attempt += 1;
    options.onPoll?.(attempt);

    const client = createClient(config);
    try {
      await client.connect();
      const lock = await client.getMailboxLock('INBOX');
      try {
        const total =
          (client.mailbox && typeof client.mailbox === 'object' ? client.mailbox.exists : 0) || 0;
        if (total > 0) {
          const startSeq = Math.max(1, total - 10);
          const candidates: Array<{
            ts: number;
            code: string;
            subject: string;
            snippet: string;
            date: string;
            keywordMatched: boolean;
          }> = [];

          for await (const msg of client.fetch(`${startSeq}:${total}`, {
            uid: true,
            envelope: true,
            source: true,
          })) {
            const msgDate = msg.envelope?.date ? new Date(msg.envelope.date) : new Date(0);
            if (msgDate.getTime() < minTimestamp) continue;

            const subject = msg.envelope?.subject || '';
            const raw = msg.source ? msg.source.toString('utf8') : '';
            const bodyText = extractReadableText(raw);
            const combined = `${subject} ${bodyText}`;
            const code = extractVerificationCode(combined);
            if (!code) continue;

            const keywordMatched =
              options.platformKeywords.length === 0 ||
              options.platformKeywords.some((kw) => combined.includes(kw));

            // 严格按平台关键字过滤，杜绝多平台同时发码或拼多多/抖店等其他平台短信串码
            if (!keywordMatched) continue;

            // 再按「必须命中的词」过滤：取文件提取码时要求邮件里真的出现「提取码」
            if (options.mustInclude && options.mustInclude.length > 0) {
              const hit = options.mustInclude.some((kw) => combined.includes(kw));
              if (!hit) continue;
            }

            candidates.push({
              ts: msgDate.getTime(),
              code,
              subject,
              snippet: bodyText.slice(0, 140),
              date: msgDate.toISOString(),
              keywordMatched,
            });
          }

          // 优先返回匹配平台关键字的最新邮件，其次返回时间最新的验证码邮件
          candidates.sort((a, b) => {
            if (a.keywordMatched !== b.keywordMatched) return a.keywordMatched ? -1 : 1;
            return b.ts - a.ts;
          });

          if (candidates.length > 0) {
            const best = candidates[0];
            return {
              code: best.code,
              subject: best.subject,
              snippet: best.snippet,
              date: best.date,
            };
          }
        }
      } finally {
        lock.release();
        await client.logout().catch(() => {});
      }
    } catch {
      await client.logout().catch(() => {});
    }

    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  throw new Error(`等待 QQ 邮箱转发验证码超时（${Math.round(timeoutMs / 1000)}秒），请确认手机短信转发服务正常工作`);
}
