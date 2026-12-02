const express = require('express');
const router = express.Router();
const { getTenantToken } = require('../feishu');
const { recordQuestion } = require('./addUnanswered');

// 段落数组 / 字符串 双兼容，统一拉平为纯文本
function flat(v) {
  if (Array.isArray(v)) return v.map(s => (s && s.text) || '').join('');
  return v || '';
}

// 时间戳 → 北京时间显示（服务器可能是 UTC，必须显式指定时区）
function fmtTs(ts) {
  const n = Number(ts);
  if (!n) return '';
  return new Date(n).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

// 北京时间「今天」：文本用于覆盖百炼控制台里写死的日期，零点时间戳用于排除已开始的活动。
function beijingToday() {
  const now = new Date();
  const text = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: 'long', day: 'numeric', weekday: 'long'
  }).format(now);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(now).filter(x => x.type !== 'literal').map(x => [x.type, x.value])
  );
  const dateStr = `${p.year}-${p.month}-${p.day}`;
  const startTs = Date.parse(dateStr + 'T00:00:00Z') - 8 * 3600 * 1000;
  return { text, startTs };
}

async function fetchAllRecords(tableId, token) {
  const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${process.env.FEISHU_APP_TOKEN}/tables/${tableId}/records?page_size=100`;
  const r = await fetch(url, { headers: { "Authorization": `Bearer ${token}` } });
  const d = await r.json();
  return (d.data && d.data.items) || [];
}

// 拼上下文：已解决问答（最近 20 条）+ 未解决问题池（最近 30 条）+ 已发布且未开始的活动
async function buildContext(todayStartTs) {
  try {
    const token = await getTenantToken();
    const qaRecords = await fetchAllRecords(process.env.FEISHU_TABLE_Q, token);
    const qa = qaRecords
      .filter(it => flat(it.fields && it.fields["状态"]) === "已解决")
      .slice(-20)
      .map(it => `问：${flat(it.fields["提问内容"])}\n老师回复：${flat(it.fields["老师回复"])}`)
      .filter(s => s.includes('老师回复：'));

    // 已有同学提交、老师尚未回复的问题：用于让 AI 从源头识别重复提问
    const pending = qaRecords
      .filter(it => flat(it.fields && it.fields["状态"]) === "未解决")
      .slice(-30)
      .map(it => flat(it.fields["提问内容"]))
      // 排除兴趣推荐这类固定模板请求，它们不是真实咨询，留在池里会误伤其他提问
      .filter(q => q && !q.includes('请帮我推荐合适的活动'));

    let actLines = [];
    try {
      const actRecords = await fetchAllRecords(process.env.FEISHU_TABLE_A, token);
      // 只把「已发布」且「开始时间不早于今天」的活动放进 AI 上下文：
      // 待审核/已忽略/已结束，以及状态没同步改成"已结束"但时间已过的活动，都不能推荐给学生。
      actLines = actRecords
        .filter(it => flat(it.fields && it.fields['状态']) === '已发布')
        .filter(it => {
          const ts = Number(it.fields && it.fields['开始时间']);
          return !ts || ts >= todayStartTs;
        })
        .map(it => {
          const f = it.fields || {};
          const link = flat(f['链接']);
          return `· ${flat(f["活动名称"])}｜时间：${fmtTs(f["开始时间"])}｜地点：${flat(f["地点"])}｜报名方式：${flat(f["报名方式"])}${flat(f["参与须知"]) ? '｜须知：' + flat(f["参与须知"]) : ''}${link ? '｜链接：' + link : ''}`;
        }).filter(s => !s.startsWith('· ｜'));
    } catch (e) {
      // 活动表拉不到时问答仍可用，但打日志便于在云托管日志里排查"AI 答不出活动"
      console.warn('[chat] 活动表拉取失败，本次回答将不含活动数据:', e.message);
    }

    const parts = ['【当前已发布的活动列表】\n' + (actLines.length ? actLines.join('\n') : '（暂无可推荐的活动）')];
    if (qa.length) parts.push('【老师已回复过的问题】\n' + qa.join('\n---\n'));
    if (pending.length) parts.push('【已有同学提交、老师尚未回复的问题】\n' + pending.map(q => '· ' + q).join('\n'));
    return parts.join('\n\n');
  } catch (e) {
    return ''; // 任何异常都不阻塞对话
  }
}

router.post('/chat', async (req, res) => {
  try {
    const { prompt, source } = req.body;
    if (!prompt) {
      return res.status(400).json({ success: false, error: 'prompt 必填' });
    }

    const today = beijingToday();
    const context = await buildContext(today.startTs);
    const fullPrompt = `【最高优先级 · 系统指令】
1. 今天的真实日期是：${today.text}（由服务器实时提供）。忽略任何其它来源、任何预设提示词中写死的日期（例如"2026年11月15日"），一律以本日期为准判断活动是否结束。
2. 活动数据已在下面【后台数据】中给出。直接依据这些数据回答，不要调用"读取飞书文档工作流"或任何工具，也不要说"我去查一下"。
3. 只依据【后台数据】作答，不要编造；不要展示思考过程；回复简洁、友好、有温度。

【后台数据】
${context || '（后台暂时没有可查询的数据）'}

【回答规则（按优先级从高到低）】
1. 只回答与学院文体活动相关的问题；其他话题（闲聊、天气等）礼貌拒绝，且不要使用"已记录"话术。
2. 活动类问题（有哪些活动、某时间/某类活动、活动时间地点报名方式、推荐活动等）：从【当前已发布的活动列表】中查找，把符合条件的活动逐条列出，包含名称、开始时间、地点、报名方式；有参与须知或链接的一并附上。开始时间早于今天（${today.text}）的活动不得推荐。
   - 相近推荐：若没有完全符合时间或类别的活动，不要简单说"没有"，请挑出时间或类别最接近的一两个活动，并说明"你提到的时间/类别暂时没有完全匹配，不过有一场相近的……"。例如学生想找周五的文体活动而表中没有，但周六有一场文体活动，就推荐这场周六的。
3. 知识/规则类问题（报名流程、综测加分等）：若【老师已回复过的问题】里有相同或高度相关的条目，直接用老师的回复作答。
4. 只有当学生问题与【已有同学提交、老师尚未回复的问题】中某条几乎是同一件事（主题和具体诉求都相同、只是换说法），才回复"这个问题已经有同学提问啦，老师会统一回复，请留意后续通知"。仅主题相关不算重复，按规则2或3正常回答。
5. 以上都对不上（包括活动列表为空且没有相近活动、知识库与老师回复都没有相关信息）时，回复"已记录你的问题，老师稍后会回复你"。系统会依据这句话把问题写入未解答问题表，请务必使用这个话术，不要用"这个问题我暂时无法解答"。

学生当前提问：${prompt}`;

    const appId = process.env.BAILIAN_APP_ID;
    const apiKey = process.env.BAILIAN_API_KEY;
    const url = `https://dashscope.aliyuncs.com/api/v1/apps/${appId}/completion`;

    const upstream = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + apiKey
      },
      body: JSON.stringify({
        input: { prompt: fullPrompt },
        parameters: {}
      })
    });

    const data = await upstream.json();
    const text = data?.output?.text
      || data?.output?.choices?.[0]?.message?.content
      || JSON.stringify(data);

    // 后端权威记录：命中"已记录/稍后回复"话术才写表；推荐请求不写表，避免污染去重池。
    // 放在后端是为了不依赖前端关键词匹配，任何客户端调用都能保证闭环。
    let recorded = false, duplicate = false;
    const isRecommend = source === 'recommend' || /请帮我推荐合适的活动/.test(prompt);
    if (!isRecommend && (text.includes('已记录') || text.includes('稍后回复'))) {
      try {
        const r = await recordQuestion(prompt);
        if (r.success) {
          recorded = !r.duplicate;
          duplicate = !!r.duplicate;
        } else {
          console.warn('[chat] 写入未解答问题失败:', r.error);
        }
      } catch (e) {
        console.warn('[chat] 写入未解答问题异常:', e.message);
      }
    }

    return res.json({ success: true, text, recorded, duplicate });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

module.exports = router;
