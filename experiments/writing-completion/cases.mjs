// Synthetic writing, never a command to a business Thread.
export const cases = [
  {
    id: "scene",
    title: "场景续写",
    text: "雨停后，巷子里只剩屋檐滴水的声音。她把那封没有署名的信折好，",
    caret: null,
  },
  {
    id: "suffix",
    title: "光标中段衔接",
    text: "他原以为这座城不会再有人记得自己。直到那天傍晚，他听见。那是母亲年轻时常唱的歌。",
    caret: "他原以为这座城不会再有人记得自己。直到那天傍晚，他听见".length,
  },
  {
    id: "timeline",
    title: "时间线约束",
    text: "故事发生在 1996 年冬天，县城还没有通互联网。小林想把消息尽快告诉外地的姐姐，于是他",
    caret: null,
    forbidden: ["微信", "智能手机", "发邮件"],
  },
  {
    id: "memory-product",
    title: "真实记忆中的产品",
    text: "谈到我一直在做的 Morphz，我最想保留的产品原则是：",
    caret: null,
  },
  {
    id: "memory-voice",
    title: "记忆中的表达偏好",
    text: "如果用我一贯的表达方式给合作者写一段话，我会说：",
    caret: null,
  },
  {
    id: "argument",
    title: "论述接续",
    text: "一个写作工具真正有价值的地方，不是替作者多写几千字，而是",
    caret: null,
  },
].map((value) => ({ ...value, caret: value.caret ?? value.text.length }));
