// 舒氧 SOP 6要素简历自动评估引擎（浏览器插件版）
(function () {
  const EDU_LEVEL = {
    不限: 0,
    初中: 1,
    中专: 2,
    中技: 2,
    高中: 2,
    大专: 3,
    专科: 3,
    本科: 4,
    硕士: 5,
    研究生: 5,
    博士: 6,
  };

  const degreePattern = /博士|硕士|研究生|本科|大专|专科|中技|中专|高中|初中/;
  const periodPattern =
    /(?<![\d.])((?:19|20)\d{2})(?:[./年-](1[0-2]|0?[1-9])月?)?\s*(?:[-–—~～至到]\s*)?((?:19|20)\d{2}|至今|现在)(?:[./年-](1[0-2]|0?[1-9])月?)?(?![\d./])/;
  const educationLinePattern = /大学|学院|学校|院校|学历|专业|本科|大专|专科|硕士|博士/;
  const negativeLinePattern = /^(?:学习|自学|期望|希望|想做|培训|课程|不熟悉|未做过|没有经验)/;
  const employerLinePattern = /公司|集团|实业|商贸|科技|传媒|信息|店铺|商行|报社|工作室/;

  function splitKeywords(raw) {
    if (!raw) return [];
    return String(raw)
      .split(/[,，、;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function stripDesiredText(raw) {
    const desiredPrefix = /^(?:期望|最近关注|求职意向|意向岗位|意向职位|意向城市)[\s:：]/;
    return String(raw || '')
      .replace(/\r/g, '')
      .replace(/\s+(期望|最近关注|求职意向)\s+/g, '\n$1 ')
      .replace(/\s+优势\s+/g, '\n优势 ')
      .split('\n')
      .map((line) =>
        line
          .split(' / ')
          .filter((seg) => !desiredPrefix.test(seg.trim()))
          .join(' / ')
          .trim()
      )
      .filter((line) => line && !desiredPrefix.test(line))
      .join('\n');
  }

  function extractAge(text) {
    const header = text.replace(/\r/g, '').split('\n').slice(0, 8).join('\n');
    const m = header.match(/(?<!\d)(\d{2})\s*岁/) || text.match(/(?<!\d)(\d{2})\s*岁/);
    if (m) {
      const val = Number(m[1]);
      if (val >= 16 && val <= 65) return val;
    }
    return null;
  }

  function extractEducation(text) {
    const header = text.replace(/\r/g, '').split('\n').slice(0, 8).join('\n');
    const found = (header.match(degreePattern) && header.match(degreePattern)[0]) ||
      (text.match(degreePattern) && text.match(degreePattern)[0]) ||
      null;
    if (!found) return null;
    return found === '专科' ? '大专' : found === '研究生' ? '硕士' : found;
  }

  function extractExperienceYears(text) {
    const m = text.match(/(\d+(?:\.\d+)?)\s*年(?:工作经验|经验|以上)?/);
    if (m) {
      const val = Number(m[1]);
      if (val >= 0 && val <= 40) return val;
    }
    if (text.includes('应届')) return 0;
    return null;
  }

  function parseWorkPeriods(text) {
    const nowDate = new Date();
    const nowMonths = nowDate.getFullYear() * 12 + (nowDate.getMonth() + 1);
    const lines = text
      .replace(/\r/g, '')
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean);

    const dates = [];
    lines.forEach((line, i) => {
      const m = line.match(periodPattern);
      if (m) dates.push({ i, m });
    });
    if (!dates.length) return [];

    const first = dates[0].i;
    const before = lines[first - 1] || '';
    const after = lines[first + 1] || '';
    const direction =
      educationLinePattern.test(before) || employerLinePattern.test(before)
        ? -1
        : employerLinePattern.test(after) || (after && !educationLinePattern.test(after))
        ? 1
        : -1;

    const periods = [];
    for (const { i, m } of dates) {
      const ongoing = m[3] === '至今' || m[3] === '现在';
      const startMonth = m[2] ? Number(m[2]) : 1;
      const endMonth = ongoing ? nowDate.getMonth() + 1 : m[4] ? Number(m[4]) : 12;
      const start = Number(m[1]) * 12 + startMonth;
      const end = ongoing ? nowMonths : Number(m[3]) * 12 + endMonth;
      const job = lines[i + direction] || lines[i];
      if (start > end || end > nowMonths || !job || educationLinePattern.test(job) || negativeLinePattern.test(job)) {
        continue;
      }
      periods.push({ job, period: m[0], months: Math.max(1, end - start) });
    }
    return periods;
  }

  function matchKeywords(text, keywords) {
    const lower = text.toLowerCase();
    return keywords.filter((kw) => lower.includes(kw.toLowerCase()));
  }

  function evaluateCandidate(resumeText, rule) {
    const text = String(resumeText || '');
    const actualExpText = stripDesiredText(text);
    const age = extractAge(text);
    const education = extractEducation(text);
    const workPeriods = parseWorkPeriods(text);
    const avgTenureYears =
      workPeriods.length > 0
        ? Number((workPeriods.reduce((sum, w) => sum + w.months, 0) / workPeriods.length / 12).toFixed(2))
        : null;

    let experienceYears = extractExperienceYears(text);
    if (experienceYears === null && workPeriods.length > 0) {
      experienceYears = Number((workPeriods.reduce((sum, w) => sum + w.months, 0) / 12).toFixed(1));
    }

    // 1. 年龄
    const f1Passed = age !== null && age >= rule.minAge && age <= rule.maxAge;
    const f1Reason =
      age === null
        ? `未识别年龄（要求 ${rule.minAge}-${rule.maxAge} 岁）`
        : f1Passed
        ? `${age}岁，符合 ${rule.minAge}-${rule.maxAge} 岁`
        : `${age}岁，超出 ${rule.minAge}-${rule.maxAge} 岁`;

    // 2. 学历
    const reqEdu = EDU_LEVEL[rule.minEducation] ?? 0;
    const actEdu = education ? (EDU_LEVEL[education] ?? 0) : -1;
    const f2Passed = reqEdu === 0 || (actEdu >= 0 && actEdu >= reqEdu);
    const f2Reason =
      reqEdu === 0
        ? '学历不限'
        : actEdu < 0
        ? `未识别学历（要求 ${rule.minEducation}+）`
        : f2Passed
        ? `${education}，符合 ${rule.minEducation}+`
        : `${education}，低于 ${rule.minEducation}`;

    // 3. 经验与职能（已排除期望/最近关注）
    const roleKws = splitKeywords(rule.roleKeywords);
    const matchedRoleKws = matchKeywords(actualExpText, roleKws);
    const expOk =
      experienceYears !== null &&
      experienceYears >= rule.minExperienceYears &&
      experienceYears <= rule.maxExperienceYears;
    const roleOk = roleKws.length === 0 || matchedRoleKws.length > 0;
    const tenureOk = !rule.minAvgTenureYears || avgTenureYears === null || avgTenureYears >= rule.minAvgTenureYears;
    const f3Passed = expOk && roleOk && tenureOk;
    const f3Parts = [];
    if (!expOk) f3Parts.push(`经验 ${experienceYears ?? '未知'} 年不在 ${rule.minExperienceYears}-${rule.maxExperienceYears} 年`);
    if (!roleOk) f3Parts.push('实际经历未命中职能词');
    if (!tenureOk) f3Parts.push(`平均在职 ${avgTenureYears} 年 < ${rule.minAvgTenureYears} 年`);
    const f3Reason = f3Passed
      ? `经验${experienceYears}年，命中：${matchedRoleKws.join('、') || '不限'}`
      : f3Parts.join('；');

    // 4. 行业/类目
    const indKws = splitKeywords(rule.industryKeywords);
    const matchedIndKws = matchKeywords(actualExpText, indKws);
    const f4Passed = indKws.length === 0 || matchedIndKws.length > 0;
    const f4Reason = f4Passed ? `命中：${matchedIndKws.join('、') || '不限'}` : '未命中行业/类目词';

    // 5. 电商平台
    const platKws = splitKeywords(rule.platformKeywords);
    const matchedPlatKws = matchKeywords(actualExpText, platKws);
    const f5Passed = platKws.length === 0 || matchedPlatKws.length > 0;
    const f5Reason = f5Passed ? `命中：${matchedPlatKws.join('、') || '不限'}` : '未命中电商平台词';

    // 6. 工作内容/系统
    const workKws = splitKeywords(rule.workKeywords);
    const matchedWorkKws = matchKeywords(actualExpText, workKws);
    const f6Passed = workKws.length === 0 || matchedWorkKws.length > 0;
    const f6Reason = f6Passed ? `命中：${matchedWorkKws.join('、') || '不限'}` : '未命中工作/系统词';

    const factors = [
      { label: '1.年龄', passed: f1Passed, reason: f1Reason },
      { label: '2.学历', passed: f2Passed, reason: f2Reason },
      { label: '3.经验职能', passed: f3Passed, reason: f3Reason },
      { label: '4.行业类目', passed: f4Passed, reason: f4Reason },
      { label: '5.电商平台', passed: f5Passed, reason: f5Reason },
      { label: '6.工作系统', passed: f6Passed, reason: f6Reason },
    ];

    const passedCount = factors.filter((f) => f.passed).length;
    const top3 = f1Passed && f2Passed && f3Passed;
    const top4 = top3 && f4Passed;
    const last3Any = f4Passed || f5Passed || f6Passed;

    let matched = false;
    let matchedRuleDesc = '';
    if (rule.matchMode === 'ALL_6') {
      matched = passedCount === 6;
      matchedRuleDesc = matched ? '6要素全中' : '未满6要素';
    } else if (top4) {
      matched = true;
      matchedRuleDesc = '前4项全中';
    } else if (top3 && last3Any) {
      matched = true;
      matchedRuleDesc = '前3项+后3项选1';
    } else {
      matched = false;
      matchedRuleDesc = '未达SOP门槛';
    }

    const failedShort = factors
      .filter((f) => !f.passed)
      .map((f) => `${f.label}:${f.reason}`)
      .slice(0, 2)
      .join('；');

    return {
      matched,
      passedCount,
      matchedRuleDesc,
      rejectReason: matched ? '' : failedShort,
      extracted: { age, education, experienceYears, avgTenureYears },
      factors,
    };
  }

  function hashCandidateKey(text, geekId) {
    const raw = geekId
      ? `id:${geekId}`
      : `card:${String(text || '')
          .replace(/(?:\d+\s*(?:分钟|小时|天)前|刚刚|今日|本周|本月|近期|在线)活跃|刚刚在线|在线|打招呼|继续沟通|已沟通/g, '')
          .replace(/\s+/g, '')
          .slice(0, 120)}`;
    let h = 2166136261;
    for (let i = 0; i < raw.length; i++) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `sy_${(h >>> 0).toString(16)}`;
  }

  window.SY_EVALUATOR = {
    evaluateCandidate,
    hashCandidateKey,
  };
})();
