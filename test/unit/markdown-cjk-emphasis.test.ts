import { describe, expect, it } from "vitest";
import { createBlockCache, splitBlocks } from "../../client/components/markdown/blocks";
import { lexBlock } from "../../client/components/markdown/lex";
import { repairTail } from "../../client/components/markdown/repair";

interface ShapeToken {
  type: string;
  raw?: string;
  text?: string;
  href?: string;
  tokens?: ShapeToken[];
  items?: Array<{ tokens: ShapeToken[] }>;
  header?: Array<{ tokens: ShapeToken[] }>;
  rows?: Array<Array<{ tokens: ShapeToken[] }>>;
}

function inline(source: string, codex = true, inlineMath = false): ShapeToken[] {
  const block = lexBlock(source, false, codex, inlineMath)[0] as unknown as ShapeToken;
  return block.tokens ?? [];
}

function summarize(tokens: readonly ShapeToken[] | undefined): string {
  return (tokens ?? []).map((token) => {
    switch (token.type) {
      case "strong":
        return `STRONG(${summarize(token.tokens)})`;
      case "em":
        return `EM(${summarize(token.tokens)})`;
      case "del":
        return `DEL(${summarize(token.tokens)})`;
      case "codespan":
        return `CODE(${token.text ?? ""})`;
      case "mathInline":
        return `MATH(${token.text ?? ""})`;
      case "link":
        return `LINK(${summarize(token.tokens)})`;
      case "text":
        return token.tokens ? summarize(token.tokens) : JSON.stringify(token.text ?? "");
      default:
        return `${token.type}(${token.raw ?? ""})`;
    }
  }).join(" + ");
}

describe("CJK-friendly emphasis and strikethrough", () => {
  it("renders the reported PPT summary paragraph with bold Chinese quotes", () => {
    const sentence =
      "严格来说，这份 PPT 讨论的是**“大语言模型驱动的交互式电力系统运行”。它并没有把 LLM 当作直接替代传统数值计算或优化求解器的“万能黑盒”，而是将其定义为连接“非结构化客观信息、人类主观意图”与“物理数值决策”的“交互驱动中枢”**。";
    expect(summarize(inline(sentence))).toBe(
      '"严格来说，这份 PPT 讨论的是" + STRONG("“大语言模型驱动的交互式电力系统运行”。它并没有把 LLM 当作直接替代传统数值计算或优化求解器的“万能黑盒”，而是将其定义为连接“非结构化客观信息、人类主观意图”与“物理数值决策”的“交互驱动中枢”") + "。"',
    );
  });

  it.each([
    ["double curly quotes", "**“交互式 LLM”**的定义", 'STRONG("“交互式 LLM”") + "的定义"'],
    ["single curly quotes", "这是**‘核心’**概念", '"这是" + STRONG("‘核心’") + "概念"'],
    ["full-width parentheses", "这是一个**（重要）**概念", '"这是一个" + STRONG("（重要）") + "概念"'],
    ["corner brackets", "这是**「核心」**思想", '"这是" + STRONG("「核心」") + "思想"'],
    ["book title marks", "参考**《电力系统分析》**教材", '"参考" + STRONG("《电力系统分析》") + "教材"'],
    ["lenticular brackets", "参见**【附录 A】**说明", '"参见" + STRONG("【附录 A】") + "说明"'],
    ["ASCII quotes in CJK", '使用**"核心"**概念', '"使用" + STRONG("\\"核心\\"") + "概念"'],
    ["ASCII parentheses in CJK", "使用**(核心)**概念", '"使用" + STRONG("(核心)") + "概念"'],
    ["trailing percent", "提升**100%**性能", '"提升" + STRONG("100%") + "性能"'],
    ["trailing plus signs", "支持**C++**语言", '"支持" + STRONG("C++") + "语言"'],
    ["trailing hash", "**C#**语言", 'STRONG("C#") + "语言"'],
    ["leading yen symbol", "税込**¥10,000**です", '"税込" + STRONG("¥10,000") + "です"'],
    ["trailing full-width period inside bold", "**这是加粗。**请注意。", 'STRONG("这是加粗。") + "请注意。"'],
    ["trailing full-width comma inside bold", "**真，**她", 'STRONG("真，") + "她"'],
    ["multiple adjacent bold spans", "这是**“A”**和**“B”**。", '"这是" + STRONG("“A”") + "和" + STRONG("“B”") + "。"'],
    ["mixed Latin and Chinese curly quotes", "LLM**“交互驱动中枢”**API", '"LLM" + STRONG("“交互驱动中枢”") + "API"'],
    ["leading Chinese quote with trailing Latin", "**“交互式 LLM”**API", 'STRONG("“交互式 LLM”") + "API"'],
    ["adjacent curly-quote bold spans with Latin separator", "**“A”**and**“B”**", 'STRONG("“A”") + "and" + STRONG("“B”")'],
    ["inline code inside bold", "使用**`code`**片段", '"使用" + STRONG(CODE(code)) + "片段"'],
    ["link inside bold", "查看**[链接](https://a.io)**内容", '"查看" + STRONG(LINK("链接")) + "内容"'],
    ["single asterisk italic with quotes", "讨论的是*“斜体”*内容", '"讨论的是" + EM("“斜体”") + "内容"'],
    ["triple asterisk bold italic", "讨论的是***“粗斜体”***内容", '"讨论的是" + EM(STRONG("“粗斜体”")) + "内容"'],
    ["nested emphasis inside CJK bold", "讨论的是**“外层*内层*”**内容", '"讨论的是" + STRONG("“外层" + EM("内层") + "”") + "内容"'],
    ["Korean nested emphasis", '*"가 **나**"*', 'EM("\\"가 " + STRONG("나") + "\\"")'],
    ["Korean mixed strong and italic", '**"가 *나*"**', 'STRONG("\\"가 " + EM("나") + "\\"")'],
    ["triple emphasis with multiple inner italics", "***API* *설정* 값**", 'STRONG(EM("API") + " " + EM("설정") + " 값")'],
    ["GFM strikethrough around curly quotes", "讨论的是~~“删除线”~~内容", '"讨论的是" + DEL("“删除线”") + "内容"'],
    ["adjacent GFM strikethrough spans", "这是~~“A”~~和~~“B”~~。", '"这是" + DEL("“A”") + "和" + DEL("“B”") + "。"'],
    ["GFM strikethrough around corner brackets", "漢~~「字」~~漢", '"漢" + DEL("「字」") + "漢"'],
  ])("parses %s: %s", (_label, source, expected) => {
    expect(summarize(inline(source))).toBe(expected);
  });

  it.each([
    ["non-BMP CJK around bold", "𠮷**（重要）**𠮷", '"𠮷" + STRONG("（重要）") + "𠮷"'],
    ["non-emoji SVS before underscore italic", "正體字。︁_Traditional._", '"正體字。︁" + EM("Traditional.")'],
    ["non-emoji SVS before double underscore bold", "“︁Git”︁__Hub__", '"“︁Git”︁" + STRONG("Hub")'],
    ["IVS before GFM strikethrough", "葛󠄀~~()a~~a", '"葛󠄀" + DEL("()a") + "a"'],
  ])("handles %s", (_label, source, expected) => {
    expect(summarize(inline(source))).toBe(expected);
  });

  it.each([
    ["arithmetic asterisks", "价格是 2 * 3 * 4 = 24", '"价格是 2 * 3 * 4 = 24"'],
    ["space before closing bold in CJK", "**强调 **的", '"**强调 **的"'],
    ["ideographic space before closing italic with non-BMP", "*強調　*𠮷", '"*強調　*𠮷"'],
    ["ideographic space before closing italic", "*强调　*", '"*强调　*"'],
    ["space before closing strikethrough in Korean", "~~강조 ~~는", '"~~강조 ~~는"'],
    ["intraword underscores in Latin", "foo_bar_baz", '"foo_bar_baz"'],
    ["intraword underscores in CJK", "中文_斜体_中文", '"中文_斜体_中文"'],
    ["slash-underscore pairs in Korean", "a/_원문/x 와 b/_원문/y", '"a/_원문/x 와 b/_원문/y"'],
    ["blank-like double underscores", "월 __회 × __분", '"월 __회 × __분"'],
    ["non-CJK paren opener stays literal", "foo**(bar)**", '"foo**(bar)**"'],
    ["non-CJK paren closer stays literal", "**(foo)**bar", '"**(foo)**bar"'],
    ["single asterisk opener leaves trailing double asterisk literal", "*a日**", 'EM("a日") + "*"'],
  ])("preserves non-emphasis delimiters for %s", (_label, source, expected) => {
    expect(summarize(inline(source))).toBe(expected);
  });

  it("handles inline math at bold boundaries and masks asterisks/tildes inside formulas", () => {
    expect(summarize(inline("这是**$x+y$**的值", true, true))).toBe('"这是" + STRONG(MATH(x+y)) + "的值"');
    expect(summarize(inline("**$x_1 + x_2$**和**$y_1$**", true, true))).toBe(
      'STRONG(MATH(x_1 + x_2)) + "和" + STRONG(MATH(y_1))',
    );
    expect(summarize(inline(String.raw`讨论的是**\(x+y\)**，其中`, true, true))).toBe(
      '"讨论的是" + STRONG(MATH(x+y)) + "，其中"',
    );
    expect(summarize(inline(String.raw`**\(x+y\)**的值`, true, true))).toBe('STRONG(MATH(x+y)) + "的值"');
    expect(summarize(inline("*$a*b$*", true, true))).toBe("EM(MATH(a*b))");
    expect(summarize(inline("**$a**b$**", true, true))).toBe("STRONG(MATH(a**b))");
    expect(summarize(inline("*$A^* + B^*$*", true, true))).toBe("EM(MATH(A^* + B^*))");
    expect(summarize(inline("~~$a~~b$~~", true, true))).toBe("DEL(MATH(a~~b))");
    expect(summarize(inline(String.raw`*\(a*b\)*`, true, true))).toBe("EM(MATH(a*b))");
    expect(summarize(inline("**重点：$x**y$ 和 $z$**", true, true))).toBe(
      'STRONG("重点：" + MATH(x**y) + " 和 " + MATH(z))',
    );
    expect(summarize(inline("前缀**$a**b$**后缀", true, true))).toBe('"前缀" + STRONG(MATH(a**b)) + "后缀"');
  });

  it("works inside headings, lists, blockquotes, table cells, and with codex disabled", () => {
    const doc = [
      "# **“交互式 LLM”**的定义",
      "",
      "- 讨论的是**“A”**和**“B”**。",
      "",
      "> 这是**（重要）**提示",
      "",
      "| 项目 | 说明 |",
      "| --- | --- |",
      "| 概念 | 这是**“核心”**能力 |",
    ].join("\n");
    const tokens = lexBlock(doc, false, false, true) as unknown as ShapeToken[];
    expect(summarize(tokens[0]?.tokens)).toBe('STRONG("“交互式 LLM”") + "的定义"');
    expect(summarize(tokens[2]?.items?.[0]?.tokens)).toBe('"讨论的是" + STRONG("“A”") + "和" + STRONG("“B”") + "。"');
    expect(summarize(tokens[4]?.tokens?.[0]?.tokens)).toBe('"这是" + STRONG("（重要）") + "提示"');
    expect(summarize(tokens[6]?.rows?.[0]?.[1]?.tokens)).toBe('"这是" + STRONG("“核心”") + "能力"');
  });

  it("converges cleanly under character-by-character streaming with repairTail", () => {
    const source = "讨论的是**“大语言模型”**。";
    const cache = createBlockCache();
    for (let len = 1; len <= source.length; len++) {
      const blocks = splitBlocks(source.slice(0, len), cache);
      const last = blocks[blocks.length - 1] ?? "";
      const repaired = repairTail(last);
      const tokens = lexBlock(repaired, len < source.length, true, true) as unknown as ShapeToken[];
      expect(tokens[0]?.type).toBe("paragraph");
    }
    expect(summarize(inline(source, true, true))).toBe('"讨论的是" + STRONG("“大语言模型”") + "。"');
  });
});
