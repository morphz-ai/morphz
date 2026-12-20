import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ProfileAvatar,
  profileAvatarInitial,
  profileAvatarSize,
  type ProfileAvatarState,
} from "../apps/web/src/ProfileAvatar.js";

test("头像尺寸稳定，姓名首字支持中文和 Unicode，不借名字猜状态", () => {
  assert.equal(profileAvatarInitial("  小林 "), "小");
  assert.equal(profileAvatarInitial("🪴 阿叶"), "🪴");
  assert.equal(profileAvatarInitial("morphz"), "M");
  assert.equal(profileAvatarInitial("  "), "M");
  assert.equal(profileAvatarSize(), 96);
  assert.equal(profileAvatarSize(24), 24);
  assert.equal(profileAvatarSize(0), 16);
  assert.equal(profileAvatarSize(900), 512);
  assert.equal(profileAvatarSize(Number.NaN), 96);
  assert.equal(profileAvatarSize(Number.POSITIVE_INFINITY), 96);
});

test("默认 Agent 头像复用真实 Morphz Logo，不再使用卡通角色", () => {
  for (const size of [18, 32, 96]) {
    const html = renderToStaticMarkup(
      createElement(ProfileAvatar, { name: "阿叶", size, allowMotion: false }),
    );
    assert.match(html, /role="img" aria-label="阿叶"/);
    assert.match(html, /data-avatar-kind="native"/);
    assert.match(html, /class="brand-mark"/);
    assert.ok(
      html.includes(
        "M13 18C13 10.8 21.4 7.6 26.8 12.2C33.8 18.2 40.6 29.2 44.6 38.4C45.6 40.7 45.6 43.3 44.8 45.6C41.8 54.4 39.2 66.2 35.8 73.6C32.2 81.4 23.2 84.8 16.6 80.2C11.4 76.6 10.4 69.2 12.4 60.4C14.2 52.6 13 43.2 13 34Z M83 18C83 10.8 74.6 7.6 69.2 12.2C62.2 18.2 55.4 29.2 51.4 38.4C50.4 40.7 50.4 43.3 51.2 45.6C54.2 54.4 56.8 66.2 60.2 73.6C63.8 81.4 72.8 84.8 79.4 80.2C84.6 76.6 85.6 69.2 83.6 60.4C81.8 52.6 83 43.2 83 34Z",
      ),
    );
    assert.match(html, /data-motion="off"/);
    assert.doesNotMatch(
      html,
      /ellipse|profile-avatar-face|profile-avatar-fold|data-concept|brand-mark-glint|agent-presence-status|tabindex|aria-live/i,
    );
  }
});

test("真实状态由调用者提供，未知不声称离线，没有额外文字下标", () => {
  const states: ProfileAvatarState[] = [
    "idle",
    "processing",
    "working",
    "approval",
    "paused",
    "waiting",
    "offline",
    "unavailable",
  ];
  for (const state of states) {
    const html = renderToStaticMarkup(
      createElement(ProfileAvatar, {
        name: "阿叶",
        state,
        label: `阿叶：实际 ${state}`,
        size: 32,
      }),
    );
    assert.match(html, new RegExp(`data-state="${state}"`));
    assert.match(html, /data-small="true"/);
    assert.match(html, new RegExp(`aria-label="阿叶：实际 ${state}"`));
    assert.doesNotMatch(html, /<text|<small|role="status"/);
    if (state === "offline" || state === "unavailable")
      assert.match(html, /data-motion="off"/);
  }
});

test("静态照片保持静态，动态图减少动态时使用 poster，无 poster 回到首字", () => {
  const still = renderToStaticMarkup(
    createElement(ProfileAvatar, {
      name: "小林",
      src: "/assets/still.png",
      state: "working",
    }),
  );
  assert.match(still, /<img/);
  assert.doesNotMatch(still, /<svg|<video|profile-avatar-face/);
  assert.match(still, /data-motion="off"/);

  for (const constraint of [
    { allowMotion: false },
    { active: false },
    { state: "unavailable" as const },
  ]) {
    const poster = renderToStaticMarkup(
      createElement(ProfileAvatar, {
        name: "小林",
        src: "/assets/dynamic.gif",
        animated: true,
        posterSrc: "/assets/poster.png",
        ...constraint,
      }),
    );
    assert.match(poster, /src="\/assets\/poster.png"/);
    assert.doesNotMatch(poster, /src="\/assets\/dynamic.gif"|<video/);
    const fallback = renderToStaticMarkup(
      createElement(ProfileAvatar, {
        name: "小林",
        src: "/assets/dynamic.webm",
        mediaType: "video",
        ...constraint,
      }),
    );
    assert.match(fallback, /data-avatar-kind="initial"/);
    assert.match(fallback, />小<\/span>/);
    assert.doesNotMatch(fallback, /<img|<video|src="/);
  }
});
