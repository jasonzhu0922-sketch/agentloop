const text = value => typeof value === "string" ? value.trim() : "";
const file = value => text(value).split(/[\\/]/).filter(Boolean).at(-1);
const withName = (action, target) => target && target !== "." ? `${action} ${target}` : action;

// Describe the operation only. Its purpose and outcome belong to the Run.
export function fallbackToolLabel(name, args) {
  switch (name) {
    case "load_skill": return withName("加载技能", text(args.name));
    case "read_source": return "读取上传的文件";
    case "extract_source_tables": return "提取上传文件中的表格";
    case "materialize_source_file": return "将上传的原文件复制到工作区";
    case "read_conversation_history": return "查看历史对话";
    case "search_history": return "搜索历史记录";
    case "read_result": return "读取先前的执行结果";
    case "materialize_result_json": return withName("保存执行结果到", file(args.path) || "工作区");
    case "recall_task_knowledge": return "查找相关任务经验";
    case "computer_list_directory": return !text(args.path) || args.path === "." ? "查看工作区文件" : withName("查看目录", file(args.path));
    case "computer_find_files": return "查找工作区文件";
    case "computer_search_text": return "搜索文件内容";
    case "read_file":
    case "computer_read_file": return withName("读取文件", file(args.path));
    case "write_file":
    case "computer_write_file": return withName("写入文件", file(args.path));
    case "computer_patch_file": return withName("修改文件", file(args.path));
    case "computer_compute_table": return "计算表格数据";
    case "computer_run_command": {
      const program = file(args.command);
      if (/^python(?:\d+(?:\.\d+)?)?$/.test(program)) return "运行 Python 程序";
      if (program === "node") return "运行 Node.js 程序";
      return "运行工作区命令";
    }
    case "convert_artifact": return withName("转换文件格式", file(args.outputPath));
    case "verify_artifact_acceptance": return withName("检查交付文件", file(args.artifactPath));
    case "register_artifacts": return "登记交付文件";
    case "webfetch": return "读取网页内容";
    case "websearch": return "搜索网络资料";
    case "mcp_amap_maps_weather": return "查询天气";
    case "mcp_amap_maps_geo": return "查询地点坐标";
    case "mcp_amap_maps_direction_driving": return "规划驾车路线";
    case "mcp_registered_report_data_call":
    case "mcp_registered_report_data_read": return "查询报表数据";
    case "mcp_registered_baowu_search_company_accounts": return "查找公司账套";
    default: return text(name).startsWith("mcp_") ? "调用外部服务" : "调用工具";
  }
}
