// 音轨可用性自检：拿 5 个真实视频样本，打印实测码率与可用档位。

import * as bili from './lib/bili';

const SAMPLES = [
  'BV1wcyYzoEE6',
  'BV1ATTi6ZEjr',
  'BV1Sm1LzsEMs',
  'BV19z4u6DEB7',
  'BV1C4yiziE9t',
];

const cookie = process.env.BILI_COOKIE || '';

(async () => {
  console.log('阶段 0 验证：测试音乐区真实视频能否取出独立音轨');
  console.log(`Cookie：${cookie ? '已设置' : '未设置（匿名请求）'}`);
  console.log('='.repeat(64));

  let ok = 0;
  for (const bvid of SAMPLES) {
    try {
      const info = await bili.getVideoInfo(bvid, cookie);
      const play = await bili.getPlayInfo(bvid, info.cid, cookie);
      const audio = bili.pickAudio(play, 'auto');
      if (!audio) {
        console.log(`[无音轨] ${bvid}  ${info.title.slice(0, 32)}`);
        console.log('         该视频只有音视频混合流，不适合做纯音频播放');
      } else {
        ok += 1;
        const kbps = Math.round((audio.bandwidth || 0) / 1000);
        const all = (audio.available || []).map((q) => `${q.id}:${q.kbps}k`).join(' ');
        console.log(`[成功]   ${bvid}  ${info.title.slice(0, 32)}`);
        console.log(`         选中 id=${audio.id} 实测=${kbps}k 类型=${audio.mimeType}`);
        console.log(`         全部档位 ${all}`);
      }
    } catch (err) {
      console.log(`[失败]   ${bvid}  ${err instanceof Error ? err.message : String(err)}`);
    }
    await new Promise((r) => setTimeout(r, 800));
  }

  console.log('='.repeat(64));
  console.log(`结果：${ok}/${SAMPLES.length} 个视频有独立音轨`);
  if (ok === 0) {
    console.log('结论：方案 B 不成立，多数视频无独立音轨，建议改用浏览器扩展方案。');
  } else if (ok < SAMPLES.length / 2) {
    console.log('结论：可用但覆盖有限，建议保留歌单手工筛选，避免自动抓取。');
  } else {
    console.log('结论：方案 B 可行，可以继续做播放器界面。');
  }
})();
