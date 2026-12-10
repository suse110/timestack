/** 程序使用记录的共享类型与「程序分类」规则（报表页与手机外屏共用）。 */

export interface AppMs {
  app: string;
  ms: number;
}

export interface AppTitle extends AppMs {
  title: string;
}

export interface AppTimelineSegment {
  startMs: number;
  endMs: number;
  app: string;
  title: string;
  afk: boolean;
}

export interface AppCategory {
  id: string;
  name: string;
  color: string;
}

interface CategoryRule extends AppCategory {
  apps: string[];
}

/** 内置分类：按 exe 文件名匹配；没命中的落到「其他」。 */
const RULES: CategoryRule[] = [
  {
    id: "dev",
    name: "开发",
    color: "#5b9bd5",
    apps: [
      "code.exe",
      "code - insiders.exe",
      "cursor.exe",
      "trae.exe",
      "trae cn.exe",
      "zcode.exe",
      "windsurf.exe",
      "zed.exe",
      "fleet.exe",
      "eclipse.exe",
      "devenv.exe",
      "idea64.exe",
      "pycharm64.exe",
      "webstorm64.exe",
      "goland64.exe",
      "clion64.exe",
      "rider64.exe",
      "rustrover64.exe",
      "datagrip64.exe",
      "phpstorm64.exe",
      "rubymine64.exe",
      "studio64.exe",
      "sublime_text.exe",
      "notepad++.exe",
      "vim.exe",
      "nvim.exe",
      "windowsterminal.exe",
      "wt.exe",
      "cmd.exe",
      "powershell.exe",
      "pwsh.exe",
      "conhost.exe",
      "git-bash.exe",
      "mintty.exe",
      "docker desktop.exe",
      "postman.exe",
      "insomnia.exe",
      "sourcetree.exe",
      "github desktop.exe",
      "hbuilderx.exe",
      "unity.exe",
      "unity hub.exe",
      "tuanjie hub.exe",
      "godot.exe",
      "bcompare.exe",
      "wish.exe",
    ],
  },
  {
    id: "web",
    name: "浏览",
    color: "#7bc47f",
    apps: [
      "chrome.exe",
      "msedge.exe",
      "firefox.exe",
      "brave.exe",
      "opera.exe",
      "vivaldi.exe",
      "arc.exe",
      "360se.exe",
      "qqbrowser.exe",
      "sogouexplorer.exe",
      "iexplore.exe",
    ],
  },
  {
    id: "chat",
    name: "沟通",
    color: "#e0a458",
    apps: [
      "wechat.exe",
      "weixin.exe",
      "wechatappex.exe",
      "qq.exe",
      "tim.exe",
      "telegram.exe",
      "discord.exe",
      "slack.exe",
      "teams.exe",
      "ms-teams.exe",
      "dingtalk.exe",
      "feishu.exe",
      "lark.exe",
      "zoom.exe",
      "wemeetapp.exe",
      "skype.exe",
      "whatsapp.exe",
    ],
  },
  {
    id: "ai",
    name: "AI 助手",
    color: "#5fd0b0",
    apps: [
      "autoclaw2.exe",
      "autoclaw.exe",
      "copilot.exe",
      "copilot chat.exe",
      "github copilot.exe",
      "doubao.exe",
      "chatgpt.exe",
      "claude.exe",
      "kimi.exe",
      "yuanbao.exe",
      "tongyi.exe",
      "qianwen.exe",
      "perplexity.exe",
      "poe.exe",
      "chatbox.exe",
      "cherrystudio.exe",
      "lm studio.exe",
      "ollama.exe",
    ],
  },
  {
    id: "doc",
    name: "文档",
    color: "#9b8ad9",
    apps: [
      "winword.exe",
      "excel.exe",
      "powerpnt.exe",
      "onenote.exe",
      "outlook.exe",
      "wps.exe",
      "et.exe",
      "wpp.exe",
      "notion.exe",
      "obsidian.exe",
      "typora.exe",
      "super productivity.exe",
      "acrobat.exe",
      "acrord32.exe",
      "sumatrapdf.exe",
      "foxitreader.exe",
      "xmind.exe",
      "mindmaster.exe",
    ],
  },
  {
    id: "design",
    name: "设计",
    color: "#e07aa4",
    apps: [
      "photoshop.exe",
      "illustrator.exe",
      "figma.exe",
      "sketch.exe",
      "coreldrw.exe",
      "aftereffects.exe",
      "premiere pro.exe",
      "audition.exe",
      "lightroom.exe",
      "canva.exe",
      "inkscape.exe",
      "gimp.exe",
      "blender.exe",
      "3dsmax.exe",
      "maya.exe",
      "cinema 4d.exe",
    ],
  },
  {
    id: "media",
    name: "影音",
    color: "#56c2c9",
    apps: [
      "potplayermini64.exe",
      "potplayermini.exe",
      "potplayer.exe",
      "vlc.exe",
      "mpv.exe",
      "spotify.exe",
      "cloudmusic.exe",
      "qqmusic.exe",
      "kugou.exe",
      "bilibili.exe",
      "iqiyi.exe",
      "youku.exe",
      "netflix.exe",
      "foobar2000.exe",
    ],
  },
  {
    id: "remote",
    name: "远程",
    color: "#c96f5a",
    apps: [
      "mstsc.exe",
      "horizon-client.exe",
      "vmware-view.exe",
      "awesun.exe",
      "sunloginclient.exe",
      "rustdesk.exe",
      "todesk.exe",
      "anydesk.exe",
      "teamviewer.exe",
      "parsec.exe",
    ],
  },
  {
    id: "system",
    name: "系统",
    color: "#8a94a6",
    apps: [
      "explorer.exe",
      "taskmgr.exe",
      "taskkill.exe",
      "systemsettings.exe",
      "settings.exe",
      "searchhost.exe",
      "textinputhost.exe",
      "pickerhost.exe",
      "startmenuexperiencehost.exe",
      "shellexperiencehost.exe",
      "applicationframehost.exe",
      "lockapp.exe",
      "dwm.exe",
      "ctfmon.exe",
      "sihost.exe",
      "runtimebroker.exe",
      "everything.exe",
      "treesizefree.exe",
      "snipaste.exe",
      "pixpin.exe",
    ],
  },
  {
    id: "game",
    name: "游戏",
    color: "#c98bd6",
    apps: [
      "steam.exe",
      "steamwebhelper.exe",
      "epicgameslauncher.exe",
      "battle.net.exe",
      "leagueclient.exe",
      "genshinimpact.exe",
      "yuanshen.exe",
      "starrail.exe",
      "minecraft.exe",
    ],
  },
];

const OTHER: AppCategory = { id: "other", name: "其他", color: "#6f7682" };
/** 内置分类清单（设置页下拉用），不含「其他」 */
export const APP_CATEGORIES: AppCategory[] = RULES.map(({ id, name, color }) => ({ id, name, color }));
const CAT_BY_ID = new Map<string, AppCategory>(APP_CATEGORIES.map((c) => [c.id, c]));
const BY_APP = new Map<string, AppCategory>();
for (const rule of RULES) for (const app of rule.apps) BY_APP.set(app, rule);

/** 用户自定义覆盖规则：exe 文件名 → 分类 id */
export interface AppRule {
  app: string;
  cat: string;
}

export type AppClassifier = (app: string) => AppCategory;

/** 归一化程序名：忽略大小写；完整路径只取文件名；不写 .exe 自动补 */
function normalizeAppName(app: string): string {
  const raw = app.trim().toLowerCase();
  if (!raw) return "";
  const base = raw.split(/[\\/]/).pop() ?? raw;
  return base.endsWith(".exe") ? base : `${base}.exe`;
}

/** 自定义规则优先于内置规则；分类 id 非法或程序名为空的规则直接忽略。 */
export function buildAppClassifier(rules: AppRule[] = []): AppClassifier {
  const custom = new Map<string, AppCategory>();
  for (const rule of rules) {
    const cat = CAT_BY_ID.get(rule.cat);
    const key = normalizeAppName(rule.app);
    if (!cat || !key) continue;
    custom.set(key, cat);
  }
  return (app: string) => {
    const key = normalizeAppName(app);
    return custom.get(key) ?? BY_APP.get(key) ?? OTHER;
  };
}

const classifyBuiltin = buildAppClassifier();

export function appCategory(app: string): AppCategory {
  return classifyBuiltin(app);
}

export function categoryTotals(
  apps: AppMs[],
  classify: AppClassifier = appCategory,
): { cat: AppCategory; ms: number; pct: number }[] {
  const acc = new Map<string, { cat: AppCategory; ms: number }>();
  let total = 0;
  for (const a of apps) {
    const cat = classify(a.app);
    const row = acc.get(cat.id) ?? { cat, ms: 0 };
    row.ms += a.ms;
    total += a.ms;
    acc.set(cat.id, row);
  }
  return [...acc.values()]
    .sort((a, b) => b.ms - a.ms)
    .map(({ cat, ms }) => ({ cat, ms, pct: total > 0 ? ms / total : 0 }));
}
