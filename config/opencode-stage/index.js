// OpenCode 2 的会话插件：只收紧工具，不替宿主答复权限请求。
// 先安装工具护栏，再注册本次私有进程独有的 agent；插件加载失败不会回退到 build。
export default {
  id: 'keel.stage',
  async setup(ctx) {
    const { name, tools, maxTurns } = ctx.options
    if (!/^keel-[0-9a-f-]{36}$/.test(name) || !Array.isArray(tools)) throw Error('invalid Keel stage')
    const allowed = new Set(tools)
    await ctx.tool.hook('execute.before', ({ tool }) => {
      if (!allowed.has(tool)) throw Error('tool outside the Keel stage')
    })
    await ctx.session.hook('context', (event) => {
      for (const id of Object.keys(event.tools)) if (!allowed.has(id)) delete event.tools[id]
    })
    await ctx.agent.transform((editor) => {
      const base = editor.get('build')
      if (!base || base.disabled) return
      editor.update(name, (agent) => {
        // 继承用户的 build 约束，不覆盖全局/MCP/工具权限，不设新的 allow。
        Object.assign(agent, base, { id: name, name, mode: 'primary' })
        if (maxTurns !== undefined) agent.steps = Math.min(maxTurns, base.steps ?? maxTurns)
      })
    })
  },
}
