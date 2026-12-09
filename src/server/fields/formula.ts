/**
 * 字段类型 —— 后端唯一的类型枚举来源。
 *
 * 历史：这个文件原本是派生字段（指标）的**公式引擎**：`FormulaNode` 表达式树、
 * `validateFormula()` 校验、`inferType()` 类型推导、`compileFormula()` 编译成 SQL、
 * `findCycle()` 循环检测。整套东西随「指标 = 可执行派生字段」这个产品方向一起下线
 * （见 docs/business-definitions-design.md §2.3 / §5）：
 *
 *   - 它把「业务含义」硬塞进「一个能编译成 SQL 的表达式」，条件、阈值、多步骤规则都表达不了；
 *   - 编译产物只会在 `execute_sql` 里被按名称替换进去，那正是要消除的歧义来源。
 *
 * 现在平台**不编译、不执行任何业务口径**。业务定义存为文本，由模型读懂后自己写 SQL。
 * 这里只剩字段自身的数据类型枚举，供字段读写与 UI 展示使用。
 *
 * 只删不增：不要再往这里加公式相关的东西，需要计算请去模型侧。
 */
export type FieldType = "string" | "integer" | "decimal" | "percentage" | "boolean" | "timestamp";
