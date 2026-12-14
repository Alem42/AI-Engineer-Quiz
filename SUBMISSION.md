# 素材检索与结果导出

[作业分支](https://github.com/Alem42/AI-Engineer-Quiz/tree/feature/asset-search-export) 基于题目提交 `3aa137c`。检出后用 `git rev-parse HEAD` 查看完整提交号。

## 运行与验证

在空目录用 Bash 执行以下命令。需要 Git、uv 和支持 FTS5、JSON 函数的 SQLite，实测使用 CPython 3.12.7 自带的 SQLite 3.45.3。

```bash
git clone -b feature/asset-search-export https://github.com/Alem42/AI-Engineer-Quiz.git
cd AI-Engineer-Quiz
uv venv --python 3.12
uv pip install -e '.[dev]'
export KEEPSTACK_AI_ENABLED=false
export KEEPSTACK_OCR_ENABLED=false
uv run --no-sync python -m keepstack seed
uv run --no-sync python -m pytest -q
uv run --no-sync python -m keepstack
```

用 `admin` / `admin` 登录 <http://localhost:8000>。在新数据目录中，seed 生成 22 张图片、1 份文档、1 段音频和 3 个集合。连续运行两次结果不变。旧版演示库会保留原图并补充文档、音频。

1. 在 Library 进入第 2 页，点击 **Export all 24 as CSV**。实测得到全部 24 条，UUID 顺序与两页拼接一致。
2. 选择 **Environment & Survey** 和 **image**，搜索 `harbor`。在 **Include all tags** 逐个输入 `approved` 和 `campaign`，每次按回车或 Add，共 4 条。在 **Exclude any tag** 加入 `internal` 后剩 3 条。切换创建时间排序，列表和 CSV 顺序同步变化。
3. 切换表格视图并刷新，条件和视图保留。再排除 `campaign`，页面提示条件冲突，导出仅含表头。点击标签可单独移除条件，**Clear filters** 清空全部筛选。

可选的浏览器回归测试使用独立临时库和本机端口，需额外安装 Playwright 和 Chromium。

```bash
uv pip install -e '.[dev,browser]'
uv run --no-sync python -m playwright install chromium
uv run --no-sync python -m pytest -q tests/browser_smoke.py
```

## 实测与取舍

- 本地 pytest 37 项通过，未安装视觉模型和 Tesseract，跳过 2 项原有测试。另有 6 项 Chromium 测试通过，覆盖上述流程、编辑草稿、原件下载、慢请求、登录过期及失败重试。API 测试还覆盖相同时间跨页、205 条导出、重复初始化和索引失败回滚。
- 列表、计数和导出共用筛选。关键词沿用 FTS 前缀匹配，纯空白不限制，纯标点返回零条。创建时间相同时按同向 ID 排序。默认每页 12 条，使用 LIMIT/OFFSET，数据变化时不保证跨请求快照。侧栏数字是全库活跃素材统计。
- 编辑和全文索引在同一事务中提交，向量在提交后更新。新增标签反向索引和状态、创建时间、ID 联合索引，代价是额外存储和写入开销。查询最多 1024 个字符、100 个标签条件。
- CSV 为 UTF-8 BOM，`tags` 为按名称排序的 JSON 数组，无标签为 `[]`。默认保留原始值，导出按钮旁可开启公式前缀保护。服务端分块输出并记录导出条数，浏览器保存前需接收完整文件，超大导出受客户端内存限制。
- 沿用现有技术栈和登录鉴权，无新增运行时依赖。页面只提供关键词检索，保留原有语义搜索 API。题目要求范围内无已知未完成项。
