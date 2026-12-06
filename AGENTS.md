## Code Review Rules

### Architecture and Design

- 凝集度、結合度、Deep Module、Locality、
  Leverageの観点から設計を評価する。
- 責務、状態の所有権、正本を明確にする。
- 不要な抽象化、間接層、重複を検出する。
- GLOSSARY.mdのドメインモデルとの整合性を確認する。

### Library Usage

- Effect、Bun、Drizzle、Claude Agent SDKなどの
  設計思想や推奨パターンに沿っているか確認する。
- 採用バージョンの公式ドキュメントや
  ソースコードを根拠に判断する。
- 標準機能の不要な再実装を検出する。

### Review Policy

- 関連する既存コードも確認する。
- 具体的な問題、影響、代替案を提示する。
- 好みや根拠のない指摘は避ける。
