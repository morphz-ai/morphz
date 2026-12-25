export const keychainZh = {
  // ApprovalCard.tsx (request_secret)
  "common.approval.tool.requestSecret": "安全输入密钥",
  "common.approval.requestSecretLabel": "请求密钥",
  "common.approval.requestSecretTarget": "安全输入密钥 · {target}",

  // keychain-helpers.ts
  "keychain.scope.runtime": "全局运行时",
  "keychain.scope.context": "当前项目",
  "keychain.scope.session": "当前会话",
  "keychain.scope.objective": "指定目标",
  "keychain.scope.execution_target": "执行节点",

  "keychain.scopeShort.all": "全部",
  "keychain.scopeShort.runtime": "全局",
  "keychain.scopeShort.context": "项目",
  "keychain.scopeShort.session": "会话",
  "keychain.scopeShort.objective": "目标",
  "keychain.scopeShort.execution_target": "节点",

  "keychain.scopeDeleteImpact.runtime":
    "此密钥为全局运行时作用域，删除后所有会话和项目都将无法继续引用它。",
  "keychain.scopeDeleteImpact.context":
    "此密钥绑定在项目作用域，删除后该项目下的相关会话将无法继续引用它。",
  "keychain.scopeDeleteImpact.session":
    "此密钥绑定在单个会话作用域，删除后该会话中的后续命令将无法继续引用它。",
  "keychain.scopeDeleteImpact.objective":
    "此密钥绑定在特定目标作用域，删除后该目标的后续执行将无法继续引用它。",
  "keychain.scopeDeleteImpact.execution_target":
    "此密钥绑定在执行节点作用域，删除后该节点上的后续执行将无法继续引用它。",

  "keychain.kind.api_key": "API 密钥",
  "keychain.kind.password": "密码",
  "keychain.kind.token": "访问令牌",
  "keychain.kind.private_key": "私钥",
  "keychain.kind.other": "机密凭据",
  "keychain.kind.default": "密钥",

  "keychain.backend.macos_keychain": "macOS 钥匙串",
  "keychain.backend.windows_credential_manager": "Windows 凭据管理器",
  "keychain.backend.morphz_env_file": "受保护环境文件",

  // KeychainWorkspace.tsx
  "keychain.title": "钥匙串",
  "keychain.error.readFailed": "暂时无法读取钥匙串。",
  "keychain.error.readUsageFailed": "暂时无法读取使用记录。",
  "keychain.error.copyFailed": "复制失败，请手动复制。",
  "keychain.error.saveFailed": "保存失败，请重试。",
  "keychain.error.scanImportsFailed": "扫描可导入别名失败。",
  "keychain.error.importFailed": "导入失败，请重试。",
  "keychain.error.deleteFailed": "删除失败，请重试。",
  "keychain.error.invalidAlias":
    "别名需以英文字母或下划线开头，仅含字母、数字与下划线（最长 128 位）。",
  "keychain.error.valueRequired": "请输入密钥值。",
  "keychain.error.scopeIdRequired": "请选择或输入要绑定的作用域对象。",

  "keychain.action.refresh": "刷新",
  "keychain.action.refreshAria": "刷新钥匙串",
  "keychain.action.import": "导入",
  "keychain.action.importing": "导入中…",
  "keychain.action.addSecret": "添加密钥",
  "keychain.action.addFirstSecret": "添加第一个密钥",
  "keychain.action.loadMore": "加载更多",
  "keychain.action.loading": "加载中…",
  "keychain.action.list": "列表",
  "keychain.action.rotateValue": "更新值",
  "keychain.action.delete": "删除",
  "keychain.action.deleting": "删除中…",
  "keychain.action.confirmDelete": "确认删除",
  "keychain.action.copyAliasAria": "复制别名",
  "keychain.action.copyRefAria": "复制安全引用",
  "keychain.action.refreshUsageAria": "刷新使用记录",
  "keychain.action.close": "关闭",
  "keychain.action.cancel": "取消",
  "keychain.action.saving": "保存中…",
  "keychain.action.saveSecurely": "安全保存",
  "keychain.action.hideValue": "隐藏密钥值",
  "keychain.action.showValue": "显示密钥值",

  "keychain.notice.copiedAlias": "已复制密钥别名。",
  "keychain.notice.copiedRef": "已复制安全引用。",
  "keychain.notice.created": "已安全保存密钥「{name}」。",
  "keychain.notice.rotated": "已更新密钥「{name}」。",
  "keychain.notice.imported": "已导入密钥「{name}」。",
  "keychain.notice.deleted": "已从钥匙串删除「{name}」。",

  "keychain.forbidden.title": "仅工作空间所有者可管理钥匙串",
  "keychain.forbidden.desc":
    "密钥明文始终由所有者专属掌控，不对协作者、共享成员或后台任务开放。",

  "keychain.sidebar.aria": "密钥列表",
  "keychain.sidebar.searchPlaceholder": "搜索别名或作用域",
  "keychain.sidebar.searchAria": "搜索密钥",
  "keychain.sidebar.filterAria": "按作用域筛选",
  "keychain.sidebar.loading": "正在读取密钥目录…",
  "keychain.sidebar.empty": "还没有保存任何密钥",
  "keychain.sidebar.noMatch": "没有匹配的密钥",

  "keychain.detail.aria": "密钥详情",
  "keychain.detail.trustBanner":
    "钥匙串仅保存并展示别名与引用，明文永远不会回显到界面、对话或大模型上下文。",
  "keychain.detail.aliasLabel": "环境变量别名",
  "keychain.detail.refLabel": "安全引用",
  "keychain.detail.scopeLabel": "可用范围",
  "keychain.detail.backendLabel": "存储后端",
  "keychain.detail.createdAtLabel": "创建时间",
  "keychain.detail.updatedAtLabel": "最近更新",
  "keychain.detail.usageAria": "最近使用记录",
  "keychain.detail.usageTitle": "最近使用记录",
  "keychain.detail.usageLoading": "正在读取使用记录…",
  "keychain.detail.usageEmpty": "近 50 条全局审计中暂无此密钥的使用记录。",
  "keychain.detail.usageTarget": "节点 {id}",
  "keychain.detail.usageSession": "会话 {id}",
  "keychain.detail.emptyTitle": "选择一个密钥查看详情",
  "keychain.detail.emptyDesc":
    "所有值均保存在系统钥匙串或受保护的托管存储中，支持随时更新或删除。",

  "keychain.editor.rotateTitle": "更新密钥：{name}",
  "keychain.editor.createTitle": "添加密钥",
  "keychain.editor.description":
    "密钥值将直接写入受保护存储，保存后不会再回显明文。",
  "keychain.editor.aliasLabel": "环境变量别名",
  "keychain.editor.aliasPlaceholder": "例如 OPENAI_API_KEY",
  "keychain.editor.newValueLabel": "新的密钥值",
  "keychain.editor.valueLabel": "密钥值",
  "keychain.editor.valuePlaceholder": "粘贴或输入密钥值",
  "keychain.editor.revealWarning": "注意：切换后将在屏幕上显示密钥明文。",
  "keychain.editor.scopeIdLabel": "绑定对象 ID",
  "keychain.editor.scopeLoading": "正在加载…",
  "keychain.editor.scopeSelectPlaceholder": "请选择",
  "keychain.editor.scopeOptionsLoading": "正在加载可选项…",
  "keychain.editor.scopeIdPlaceholder": "输入对象 ID",

  "keychain.import.title": "导入已有密钥别名",
  "keychain.import.description":
    "仅扫描别名名称并登记到钥匙串元数据，不会在界面显示任何明文值。",
  "keychain.import.sourceBackendLabel": "来源后端",
  "keychain.import.loading": "正在扫描可导入的别名…",
  "keychain.import.empty": "当前后端没有尚未纳管的别名。",

  "keychain.delete.title": "删除密钥「{name}」？",
  "keychain.delete.warning":
    "此操作仅删除 Morphz 本地/托管存储中的密钥记录，不会在外部服务商处吊销原密钥。",

  // SecretInputApprovalCard.tsx
  "keychain.approval.scopeTarget": "当前执行节点",
  "keychain.approval.valueRequired": "请输入要保存的密钥值。",
  "keychain.approval.submittingProvide": "正在安全保存至钥匙串并继续…",
  "keychain.approval.submittingExisting": "正在确认使用已有密钥…",
  "keychain.approval.readyNotice": "密钥已就绪，智能体将继续执行。",
  "keychain.approval.saveFailed": "保存密钥失败，请重试。",
  "keychain.approval.denying": "正在拒绝此密钥请求…",
  "keychain.approval.denied": "已拒绝此次密钥请求。",
  "keychain.approval.denyFailed": "未能提交拒绝操作，请重试。",
  "keychain.approval.inspectExecution": "查看执行",
  "keychain.approval.titleWithLabel": "需要安全输入：{label}",
  "keychain.approval.titleDefault": "需要安全输入密钥",
  "keychain.approval.replaceBadge": "建议更新",
  "keychain.approval.trustNote":
    "明文直接写入钥匙串，不进入对话记录，也不会发给大模型。",
  "keychain.approval.readonlyNote": "仅工作空间所有者可安全提供密钥。",
  "keychain.approval.deny": "拒绝",
  "keychain.approval.modeLegend": "选择密钥提供方式",
  "keychain.approval.useExisting": "使用已保存的密钥",
  "keychain.approval.scopeNotCovered": " · 当前作用域未覆盖，需覆盖保存或调整作用域",
  "keychain.approval.provideNew": "输入新值并覆盖保存",
  "keychain.approval.valueFieldLabel": "{name} 值",
  "keychain.approval.valueHint": "保存后将仅通过环境变量别名引用，不会回显。",
  "keychain.approval.submitting": "处理中…",
  "keychain.approval.confirmUseExisting": "确认使用并继续",
  "keychain.approval.saveAndContinue": "安全保存并继续",
} as const;
