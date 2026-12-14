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

用 `admin` / `admin` 登录 <http://localhost:8000>。仅在新数据目录运行一次 seed，生成 24 个素材和 3 个集合。

1. 在 Library 进入第 2 页，点击 **Export all as CSV**。实测得到全部 24 条，UUID 顺序与两页拼接一致。
2. 选择 **Environment & Survey** 和 **image**，搜索 `harbor`。在 **Include all tags** 逐个输入 `approved` 和 `campaign`，每次按回车或 Add，共 4 条。在 **Exclude any tag** 加入 `internal` 后剩 3 条。切换创建时间排序，列表和 CSV 顺序同步变化。
3. 再排除 `campaign`，列表为空，导出仅含表头。点击标签可单独移除条件，**Clear filters** 清空全部筛选。

## 实测与取舍

- pytest 共 31 项通过，未安装本地视觉模型和 Tesseract，跳过 2 项原有测试。新增的 `tests/test_search_api.py` 在临时库生成跨页同时间数据，覆盖组合条件、鉴权、非法参数、205 条导出和编辑后查询。Chromium 另实测了上述流程、修改标题与标签、快速切换、加载失败重试和下载失败提示。
- 列表、总数与导出共用参数化筛选。关键词沿用原有 FTS 前缀匹配，纯空白不限制，纯标点返回零条。创建时间相同时按同向 ID 排序。每页 12 条，使用 LIMIT/OFFSET，数据变化时不保证跨请求快照。侧栏数字是全库活跃素材统计。
- CSV 用 UTF-8 BOM 编码，`tags` 是按名称排序的 JSON 字符串数组，空标签为 `[]`。服务端分块输出，浏览器需接收完整文件后保存，超大导出受浏览器内存限制。
- 沿用现有技术栈和登录鉴权，无新增运行时依赖。页面只提供关键词检索，保留原有语义搜索 API。题目要求范围内无已知未完成项。
