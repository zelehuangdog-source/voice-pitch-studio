# 实时变调助手 (Voice Pitch Studio)

面向 **Windows 11 (x64)** 的实时变声与专业调音桌面软件。界面采用现代扁平组件风格，内置原声输出、吸氦气、如来佛祖、极恶贝利亚 4 个基础预设（支持自定义新增、管理与编辑）、10 参数专业调音台、RNNoise 神经网络 AI 降噪和双路实时音量电平表。

![界面截图](docs/screenshot-main.png)

## 功能一览
- **预设变声 / 调音台双模式**：默认进入「预设变声」，19 张预设卡（含「原声输出」「如来佛祖」「极恶贝利亚」「萌妹甜嗓」等），点击即生效并同步参数到调音台。
- **专业调音台**：默认只显示音调，展开「专业调音台」可调音色共鸣、低频厚度、恶嗓低吼、明亮度、沙哑嘶吼、播音压缩、大殿混响、混响时长、回声、机器人电音共 10 项参数；**滑块与数字输入框双向同步**，支持键盘输入具体数值。
- **自研 WSOLA 实时变调引擎**：基于双抽头波形相似度搜索（Cross-correlation guided WSOLA）+ 线性插值，音高变调不变语速，无传统重叠相加 OLA 的相位干涉问题，升调降调准确清晰。
- **AI 降噪**：内嵌 `@shiguredo/rnnoise-wasm` 离线 WASM 模型，按 480 样本帧实时过滤环境噪声。
- **设备设置与音量条**：输入设备（麦克风）与输出设备下拉框严格对齐，默认「跟随系统」；各自下方实时显示 **录制音量 / 播放音量** 24 段电平柱和 dB 值。
- **窗口与系统集成**：无边框圆角风格自定义标题栏、窗口置顶、开机自启动、系统托盘常驻（关闭按钮隐藏到托盘，托盘菜单可开关变声或退出）、最小化后台不降频（`backgroundThrottling: false`）。
- **安装与卸载**：NSIS 安装向导支持**自定义安装目录**；软件设置内提供**卸载软件**按钮。

## 下载安装（用户）
在 [Releases](https://github.com/zelehuangdog-source/voice-pitch-studio/releases) 页面下载最新版 `VoicePitchStudio-*-Setup-x64.exe` 双击安装即可。

> 首次安装若遇到 Windows SmartScreen 蓝色拦截提示，点「更多信息」→「仍要运行」即可（未购买商业签名证书）。

### 在游戏 / 语音软件里使用变声
软件处理链路是 **输入设备 → 软件 DSP 处理 → 输出设备**：
- **本机试听**：保持「输出设备」为「跟随系统」（或选你的耳机），打开「开启变声」即可直接听到效果。
- **给游戏/QQ 队友听**：安装免费虚拟声卡 VB-Cable 后，把软件「输出设备」选为 `CABLE Input`，在游戏/QQ 的麦克风设置里选 `CABLE Output`，此时队友听到的就是处理后的声音，本机也不会外放。

## 本地开发与测试

```bash
npm install
npm start          # 启动桌面应用
npm run smoke      # 运行内置离线 DSP 自检（变调精度、失真谐波、RNNoise、结构检查）后自动退出
```

打 Windows 安装包（需要在 Windows 环境或 GitHub Actions 上执行）：

```bash
npm run dist:win   # 生成 NSIS 安装包到 dist/ 目录
```

## 目录结构

```
src/
  main/main.js          Electron 主进程：窗口、托盘、权限、开机自启、卸载、单实例锁、冒烟测试入口
  preload/preload.js    contextBridge 安全桥接（desktopAPI）
  renderer/
    index.html          界面结构
    styles.css          shadcn 风格主题变量与组件样式 + 桌面窗口适配样式
    app.js              业务逻辑、WSOLA 变调、RNNoise 降噪、Web Audio 效果链、设备路由与电平表
    presets-data.js     4 个内置基础预设参数、Fluent 插画 SVG 与图标数据
    rnnoise.js          内嵌 WASM 的 RNNoise 降噪库（Apache-2.0）
    tailwind.js         离线内嵌 Tailwind CSS 运行时
build/                  应用图标（icon.png / icon.ico / tray.png）
.github/workflows/      GitHub Actions Windows 构建与自动化验证工作流
licenses/               第三方开源许可证文本
```

## 第三方许可
详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。本项目代码采用 MIT License 开源。
