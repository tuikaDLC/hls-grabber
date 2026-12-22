# 同梱している第三者のソフトウェア

この拡張機能は、動画の結合・変換とサムネイルの作成に [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) を使っています。`vendor/` フォルダに、配布されているファイルをそのまま(改変せずに)同梱しています。

## @ffmpeg/core 0.12.6

- ファイル: `vendor/core/ffmpeg-core.js`、`vendor/core/ffmpeg-core.wasm`
- 内容: [FFmpeg](https://ffmpeg.org/) を WebAssembly 向けにビルドしたもの
- ライセンス: パッケージの表記は MIT ですが、中身のバイナリは FFmpeg を `--enable-gpl`、libx264、libx265 付きでビルドしたものです。そのため [FFmpeg のライセンス規定](https://ffmpeg.org/legal.html)により、バイナリには **GPL(バージョン2以降)** が適用されます。
- 入手元・ソースコード: <https://github.com/ffmpegwasm/ffmpeg.wasm>(ビルド手順は同リポジトリの `Dockerfile` と `build/`)
- 配布パッケージ: <https://www.npmjs.com/package/@ffmpeg/core/v/0.12.6>

FFmpeg は FFmpeg プロジェクトの開発者の著作物です。FFmpeg 本体と、ビルドに含まれる各ライブラリ(x264、x265 など)のソースコードとライセンスは、上記リポジトリのビルド定義からたどれます。

## @ffmpeg/ffmpeg 0.12.x

- ファイル: `vendor/ffmpeg/*.js`
- 内容: ffmpeg-core をブラウザから呼び出すためのラッパー
- ライセンス: **MIT**
- 著作権: Copyright (c) 2019 Jerome Wu
- 入手元: <https://github.com/ffmpegwasm/ffmpeg.wasm>

```
MIT License

Copyright (c) 2019 Jerome Wu

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## この拡張機能全体のライセンス

HLS Grabber 自体は GPL-3.0-or-later で配布しています([LICENSE](LICENSE))。GPL(バージョン2以降)が適用される ffmpeg-core のバイナリと、MIT の @ffmpeg/ffmpeg は、どちらも GPL-3.0 と両立します。
