/**
 * Element Plus 是通过 app.use(ElementPlus) 全局注册的，模板里直接写 <el-xxx>。
 * 这里补上全局组件 / 指令的类型，vue-tsc（strictTemplates）才能检查
 * 「组件是否存在」「属性和事件是否传对」。
 */
declare module 'vue' {
  export interface GlobalComponents {
    ElAlert: typeof import('element-plus/es')['ElAlert'];
    ElButton: typeof import('element-plus/es')['ElButton'];
    ElButtonGroup: typeof import('element-plus/es')['ElButtonGroup'];
    ElCheckbox: typeof import('element-plus/es')['ElCheckbox'];
    ElColorPicker: typeof import('element-plus/es')['ElColorPicker'];
    ElDialog: typeof import('element-plus/es')['ElDialog'];
    ElDivider: typeof import('element-plus/es')['ElDivider'];
    ElDrawer: typeof import('element-plus/es')['ElDrawer'];
    ElDropdown: typeof import('element-plus/es')['ElDropdown'];
    ElDropdownItem: typeof import('element-plus/es')['ElDropdownItem'];
    ElDropdownMenu: typeof import('element-plus/es')['ElDropdownMenu'];
    ElForm: typeof import('element-plus/es')['ElForm'];
    ElFormItem: typeof import('element-plus/es')['ElFormItem'];
    ElIcon: typeof import('element-plus/es')['ElIcon'];
    ElInput: typeof import('element-plus/es')['ElInput'];
    ElInputNumber: typeof import('element-plus/es')['ElInputNumber'];
    ElOption: typeof import('element-plus/es')['ElOption'];
    ElPopover: typeof import('element-plus/es')['ElPopover'];
    ElProgress: typeof import('element-plus/es')['ElProgress'];
    ElRadio: typeof import('element-plus/es')['ElRadio'];
    ElRadioButton: typeof import('element-plus/es')['ElRadioButton'];
    ElRadioGroup: typeof import('element-plus/es')['ElRadioGroup'];
    ElResult: typeof import('element-plus/es')['ElResult'];
    ElSelect: typeof import('element-plus/es')['ElSelect'];
    ElStep: typeof import('element-plus/es')['ElStep'];
    ElSteps: typeof import('element-plus/es')['ElSteps'];
    ElSwitch: typeof import('element-plus/es')['ElSwitch'];
    ElTabPane: typeof import('element-plus/es')['ElTabPane'];
    ElTable: typeof import('element-plus/es')['ElTable'];
    ElTableColumn: typeof import('element-plus/es')['ElTableColumn'];
    ElTabs: typeof import('element-plus/es')['ElTabs'];
    ElTag: typeof import('element-plus/es')['ElTag'];
    ElTooltip: typeof import('element-plus/es')['ElTooltip'];
    ElTree: typeof import('element-plus/es')['ElTree'];
  }

  export interface GlobalDirectives {
    vLoading: typeof import('element-plus/es')['ElLoadingDirective'];
  }
}

export {};
