# Third-party notices

The root GPL licence covers owner-authored MDviewer code and documentation. npm
dependencies retain the licences recorded in `package-lock.json`; these include
MIT, MIT-0, ISC, Apache-2.0, CC0-1.0, Zlib, MPL-2.0 and Unlicense
(`markdown-it-anchor`) components. They are not
relicensed by this project.

`npm run build` writes this notice, the complete GPL text, an exact source link,
and the installed dependency licence texts into `dist/`. Preserve those files
when redistributing or deploying the built application and satisfy the
corresponding dependency terms.

The PDF engine `@embedpdf/pdfium` is PDFium (BSD-3-Clause, Apache-2.0) compiled to WebAssembly
under an MIT wrapper. The libraries compiled into its `pdfium.wasm` and their licence texts are
listed in `docs/licenses/PDFIUM_THIRD_PARTY_NOTICES.txt`, which the build appends to
`THIRD_PARTY_LICENSES.txt`.

The names of emoji in `src/render/emojiNames.ts` come from the npm package `gemoji` 8.1.0, which takes them from
GitHub's own `gemoji` project. The package's licence:

```text
(The MIT License)

Copyright (c) 2014 Titus Wormer <tituswormer@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```
