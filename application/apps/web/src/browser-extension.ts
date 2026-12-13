const notice = document.querySelector("output")!;
for (const row of document.querySelectorAll(".addresses > div")) {
  const code = row.querySelector("code")!;
  const button = row.querySelector("button")!;
  let reset: number | undefined;
  button.onclick = async () => {
    const address = code.textContent;
    try {
      await navigator.clipboard.writeText(address);
      notice.textContent = address + " 已复制";
      button.textContent = "已复制";
    } catch {
      window.getSelection()?.selectAllChildren(code);
      notice.textContent = "请手动复制选中的地址。";
      button.textContent = "请手动复制";
    }
    clearTimeout(reset);
    reset = window.setTimeout(() => (button.textContent = "复制"), 2000);
  };
}
