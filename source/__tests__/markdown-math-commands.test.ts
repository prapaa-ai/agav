import { describe, expect, it } from "vitest";
import { renderMathInMarkdown } from "../components/markdown-math.js";
import { renderMarkdown } from "../components/markdown-text.js";

const render = (formula: string) => renderMathInMarkdown(`$$${formula}$$`);

describe("LaTeX commands that models use in worked solutions", () => {
	it.each([
		// The box around the final answer
		[String.raw`\boxed{42}`, "42"],
		[String.raw`x = \boxed{\frac{1}{4}}`, "x = (1)/(4)"],
		[String.raw`\boxed{\frac{1}{4}}^2`, "((1)/(4))²"],
		[String.raw`\boxed{\text{(C)}}`, "(C)"],
		// Degrees, primes and capital superscripts
		[String.raw`180^\circ - 2 \times 72^{\circ}`, "180° - 2 × 72°"],
		[String.raw`f^\prime(x) + f^{\prime\prime}(x)`, "f′(x) + f″(x)"],
		[String.raw`f \circ g`, "f ∘ g"],
		[String.raw`A^T B^{-1}`, "Aᵀ B⁻¹"],
		[String.raw`\sum_{i=1}^N x_i`, "∑ᵢ₌₁ᴺ xᵢ"],
		// Roots
		[String.raw`\sqrt{x}+\sqrt[2]{x}+\sqrt[3]{x}+\sqrt[4]{x}`, "√(x)+√(x)+∛(x)+∜(x)"],
		[String.raw`\sqrt[5]{\alpha}+\sqrt[ n ] 2`, "⁵√(α)+ⁿ√(2)"],
		[String.raw`\sqrt[3]{\frac{1}{2}}^2`, "∛((1)/(2))²"],
		// Modulus
		[String.raw`x \equiv 5 \pmod{13}`, "x ≡ 5 (mod 13)"],
		[String.raw`x \equiv 5\pmod n.`, "x ≡ 5 (mod n)."],
		[String.raw`a\bmod b = a \bmod b = a \mod b`, "a mod b = a mod b = a mod b"],
		// Binomials and fractions
		[String.raw`\binom{n}{k} = \dbinom n k = \tbinom{n}{k}`, "(n choose k) = (n choose k) = (n choose k)"],
		[String.raw`\cfrac{1}{2}`, "(1)/(2)"],
		// Geometry
		[String.raw`\triangle ABC, \overline{AB}, 0.\overline{3}`, "△ ABC, A\u0305B\u0305, 0.3\u0305"],
		// Relations and arrows
		[String.raw`\{x \mid 0 \leqslant x \geqslant 1\}`, "{x ∣ 0 ≤ x ≥ 1}"],
		[String.raw`a \not\equiv b, a \not= b, a \not\in B`, "a ≢ b, a ≠ b, a ∉ B"],
		[String.raw`a \longrightarrow b \Longrightarrow c \Longleftrightarrow d`, "a ⟶ b ⟹ c ⟺ d"],
		[String.raw`a_1 + \dotsb + a_n, a_1 \dotsm a_n`, "a₁ + ⋯ + aₙ, a₁ ⋯ aₙ"],
		// Functions and fonts
		[String.raw`\arcsin x + \arccos x + \arctan x + \lg x`, "arcsin x + arccos x + arctan x + lg x"],
		[String.raw`\Pr(A) + \mathbb{E}[X]`, "Pr(A) + 𝔼[X]"],
		[String.raw`\operatorname*{argmax}_x \mathcal{L}(\boldsymbol{\theta})`, "argmaxₓ L(θ)"],
		[String.raw`\bold{v}\mbox{ or }\textnormal{w}`, "v or w"],
		// Layout has no meaning on one line
		[String.raw`\displaystyle\sum\limits_{i} x + \int\nolimits_a\textstyle y`, "∑ᵢ x + ∫ₐ y"],
	])("renders %s", (formula, expected) => {
		expect(render(formula)).toBe(expected);
	});

	it.each(["left", "middle", "right", "big", "bigl", "bigr", "Big", "Bigl", "Bigr", "bigg", "biggl", "biggr"])("reads every delimiter after \\%s", (size) => {
		const delimiters = [String.raw`\{`, String.raw`\}`, String.raw`\|`, "|", "(", ")", "[", "]", "<", ">", String.raw`\rangle`];
		expect(render(delimiters.map((delimiter) => `\\${size}${delimiter}`).join(","))).toBe("{,},‖,|,(,),[,],⟨,⟩,⟩");
		expect(render(`x\\${size} .y`)).toBe("xy");
		const unknown = `\\${size}\\foo`;
		expect(render(unknown)).toBe(`$$${unknown}$$`);
	});

	it.each([
		[String.raw`a_{n + 1} - a_{n - 1}`, "aₙ₊₁ - aₙ₋₁"],
		[String.raw`x_{\text{in use}}`, "x_(in use)"],
		[String.raw`x_{i j}`, "x_(i j)"],
	])("ignores only the spaces around operators in %s", (formula, expected) => {
		expect(render(formula)).toBe(expected);
	});

	it.each([
		String.raw`\boxed`,
		String.raw`\sqrt[x+1]{2}`,
		String.raw`\sqrt[3`,
		String.raw`\binom{n}`,
		String.raw`\pmod`,
		String.raw`\not a`,
		String.raw`\overline{A \cup B}`,
	])("keeps %s as it is", (formula) => {
		expect(render(formula)).toBe(`$$${formula}$$`);
	});

	it("shows the final answer of a reply without LaTeX", () => {
		const reply = String.raw`The angle is \(\boxed{60^\circ}\), and **\(7 + 8 \equiv \boxed{2} \pmod{13}\)**.`;
		expect(renderMarkdown(reply).replace(/\x1b\[[0-9;]*m/g, "").trim()).toBe("The angle is 60°, and 7 + 8 ≡ 2 (mod 13).");
	});
});
