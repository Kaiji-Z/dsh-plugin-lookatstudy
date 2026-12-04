// Vendored from LookatStudy src/main/services/pure/rmd-parser.ts (MIT License, https://github.com/Kaiji-Z/LookatStudy).
// One plugin-side patch (2026-12 audit, marked 本地补丁 at the site): the YAML front-matter strip
// tolerates CRLF — a Windows-authored .Rmd begins with ---\r\n, the upstream pattern never matched,
// and the whole front matter leaked into the lesson body. Otherwise unmodified. PDF/PPTX branches
// resolve unavailable optional libs and are skipped per upstream try/catch.
/**
 * R Markdown (.Rmd) → Markdown 转换器。
 *
 * R 语言/统计课程常用 .Rmd。正文已是 markdown,只需:
 *   - 剥 YAML front matter(---\n...\n---)
 *   - ```{r} → ```r 代码块归一化(剥 chunk 名 + 参数)
 *   - ```{python} → ```python 等,通用 {lang} 归一化
 *   - 保持正文 markdown 原样
 *
 * 纯函数,便于 verify 脚本测。
 */

export interface ParsedRmd {
  markdown: string;
}

/**
 * 解析 .Rmd 文本,转成标准 markdown。
 *
 * @param rmdText .Rmd 文件内容
 * @returns { markdown }
 */
export function parseRmd(rmdText: string): ParsedRmd {
  let result = rmdText;

  // 1. 剥 YAML front matter(文件开头的 ---\n...\n---)
  // 本地补丁:\r? 兼容 CRLF——Windows 作者的 .Rmd 以 ---\r\n 开头,原式
  // 匹配不上,front matter 整段泄漏进课时正文(兄弟模块均归一 CRLF)。
  result = result.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, "");

  // 2. 代码块归一化: ```{r chunk-name, echo=FALSE} → ```r
  // 匹配 ```{lang ...} 形式(Pandoc / knitr chunk 语法)
  result = result.replace(/```{(\w+)[^}]*}.*$/gm, (_match, lang) => {
    return "```" + (lang ?? "");
  });

  return { markdown: result.trim() };
}
