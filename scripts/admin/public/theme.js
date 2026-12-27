/** 首次绘制前定好深浅色，免得闪一下：手动选过就用选的，否则跟随系统 */
{
  const system = window.matchMedia('(prefers-color-scheme: dark)')
  const apply = () => {
    document.documentElement.dataset.theme = localStorage.getItem('admin_theme') || (system.matches ? 'dark' : 'light')
    document.dispatchEvent(new Event('themechange'))
  }
  window.setAdminTheme = (theme) => {
    // 选回与系统相同的，就继续跟随系统
    if (theme === (system.matches ? 'dark' : 'light')) localStorage.removeItem('admin_theme')
    else localStorage.setItem('admin_theme', theme)
    apply()
  }
  system.addEventListener('change', apply)
  apply()
}
