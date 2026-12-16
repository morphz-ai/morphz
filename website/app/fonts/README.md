# Developer homepage display fonts

These assets are served with the site. Both are distributed under the SIL Open Font License, version 1.1. The license and copyright notices are beside the fonts.

- [Noto Serif SC](https://github.com/google/fonts/tree/main/ofl/notoserifsc), NotoSerifSC[wght].ttf, source SHA-256 `050080d9255a86808f2945bffac582b31ef32bc36411ce29563b4961670c66f9`.
- [Source Serif 4](https://github.com/google/fonts/tree/main/ofl/sourceserif4), SourceSerif4[opsz,wght].ttf, source SHA-256 `97b2d4da6e3cb494b5a1e66ae176914d852ccabef49e0c02c0df25f3e39aca0b`.

Rebuild from those source files with FontTools and Brotli. When changing Chinese display copy, add new heading characters to the subset. Body and UI text use the site's existing font stack.

```sh
pyftsubset 'NotoSerifSC[wght].ttf' --text='、。一上下不与专业个中交从付以任企体作保修入全共具内到制务历可台史各同商在地境备多大它安实对工并开忆志执持接控支放文断方日时智本次法测源环用界留的目码程系级线结给统置能脑自范行装规订让记论设话跨边运逐里项，' --flavor=woff2 --output-file=noto-serif-sc-display.woff2
pyftsubset 'SourceSerif4[opsz,wght].ttf' --unicodes='U+0000-00FF,U+2000-206F' --flavor=woff2 --output-file=latin.woff2
fonttools varLib.instancer latin.woff2 opsz=32 wght=700 -o source-serif-4-latin.woff2
```
