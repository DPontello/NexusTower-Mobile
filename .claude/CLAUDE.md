# Contexto do Projeto: NexusTower-Mobile

Este documento serve como a fonte da verdade e guia de diretrizes para o desenvolvimento do jogo mobile **NexusTower-Mobile**. Toda e qualquer iteração de código fornecida pelo Claude deve respeitar estritamente as regras, arquitetura e padrões de design descritos aqui.

---

## 1. Visão Geral do Jogo
* **Gênero:** Casual Merge & Tower Defense (Estilo *Merge Defense* / *Rush Royale*).
* **Plataforma Alvo:** Mobile (iOS e Android via Capacitor/Cordova) em modo Retrato (Portrait).
* **Plataforma de Testes:** Navegadores desktop (Chrome, Edge, Firefox, Safari).
* **Objetivo Comercial:** Alta retenção através de loops de jogabilidade viciantes e ganchos claros para monetização (anúncios premiados e compras no app).

---

## 2. Stack Tecnológica e Restrições
* **Core:** HTML5 Puro (`<canvas>`), CSS3 Moderno, JavaScript Vanilla (ES6+).
* **Dependências Externas:** NENHUMA (sem frameworks pesados como Phaser ou Pixi.js, para garantir leveza máxima e facilidade de portabilidade via WebView).
* **Design Responsivo:** A área de jogo deve manter uma proporção estrita de aspecto mobile (ex: 9:16), centralizada na tela do computador com um fundo elegante ao redor para simular a experiência móvel durante os testes.

---

## 3. Arquitetura do Código e Segurança
Para garantir que o jogo seja seguro para publicação e escalável, siga estas diretrizes arquiteturais:

* **Gerenciamento de Estado Seguro:**
  * O estado crítico do jogo (moedas, gemas, nível das torres, progresso das ondas) deve ser mantido dentro de um escopo fechado (IFFE ou Módulo ES6) para evitar manipulação direta pelo console do navegador (`window.score = 99999`).
  * Use um padrão de arquitetura desacoplada (ex: Event-Driven ou MVC simples), separando o **Estado (Model)**, a **Lógica do Jogo (Controller)** e a **Renderização do Canvas (View)**.
* **Modularidade para Portabilidade:**
  * Evite funções globais espalhadas. Centralize eventos de input (toque/clique) de forma que possam ser facilmente adaptados para APIs nativas mobile depois.
  * O código deve ser limpo, autocontido e pronto para ser empacotado pelo Capacitor.

---

## 4. Game Design e Estética (Casual Premium)
* **Visual:** Paleta de cores vibrante, desaturada e profissional (evitar cores primárias puras ou neon excessivo).
* **Grid do Tabuleiro:** Um grid na parte inferior da tela para o posicionamento e fusão de torres (estilo merge).
* **Trilha de Invasão:** Um caminho na parte superior por onde os inimigos caminham em direção à base do jogador.
* **Feedback Visual:** Efeitos sutis de partículas no Canvas para fusões bem-sucedidas, tiros e destruição de inimigos para aumentar a sensação de satisfação do usuário (game feel/juice).

---

## 5. Estrutura de Monetização Planejada (Ganchos de Código)
O código deve prever ganchos e flags para:
1. **Anúncios Premiados (Rewarded Ads):** Dobrar moedas ao final da onda, reviver a base, ou ganhar uma torre rara de graça.
2. **Loja In-App:** Compra de gemas para acelerar upgrades permanentes.

---

## 6. Fases de Desenvolvimento (Roteiro)
* **Fase 1:** Estrutura base, Loop do Jogo (Game Loop), Grid de Fusão e Arrastar/Soltar (Drag & Drop).
* **Fase 2:** Lógica dos Inimigos (Pathfinding simples), Sistema de Ondas e Combate (Torres atirando).
* **Fase 3:** Sistema de Economia Seguro, Upgrades, Loja e Interface UI (HUD).
* **Fase 4:** Polimento Visual (Partículas, Transições) e Preparação para o Capacitor.

---

## 7. Diretrizes de Versionamento e Git Flow
O desenvolvimento seguirá um fluxo rigoroso de ramificação e padronização de commits para garantir estabilidade do código, prevenção de regressões e rastreabilidade fácil durante compilações para lojas.

### 7.1 Estrutura de Branches (Três Níveis)
* **`master` / `main` (Produção):** * Apenas código estável e testado.
  * Nunca receba commits diretos de código de trabalho.
  * Atualizada apenas via merge da `dev` quando um novo *build* for aprovado para App Store/Play Store.
* **`dev` (Integração):** * O espelho contínuo da produção. 
  * Funciona como laboratório onde todas as novas implementações se encontram e são testadas juntas.
  * Não recebe commits diretos de trabalho.
* **`feature/*`, `fix/*`, `chore/*` (Trabalho Ativo):** * Ramificações temporárias criadas *sempre* a partir da `dev`.
  * Todo o código, por menor que seja, deve ser implementado aqui.
  * Após conclusão e teste, recebem *merge* de volta para a `dev` e são deletadas.

### 7.2 Padrão de Commits (Conventional Commits)
Cada iteração ou bloco de código entregue deve obedecer aos padrões semânticos de commit, mantendo atomicidade (uma ação lógica por commit) e mensagens claras no imperativo.

**Tipos Aceitos:**
* `feat:` Para novas funcionalidades ou lógicas de jogo (Ex: `feat: implementa mecânica de fusão de torres nivel 1 e 2`).
* `fix:` Para correção de bugs e vulnerabilidades (Ex: `fix: impede pontuação negativa ao vender torres`).
* `refactor:` Para otimizações ou reescrita de lógica sem alterar comportamento (Ex: `refactor: otimiza colisão de projéteis`).
* `style:` Para ajustes de formatação, linting, etc.
* `chore:` Para tarefas estruturais ou dependências (Ex: `chore: prepara ambiente para build do Capacitor`).
* `docs:` Para atualizações no Game Design Document (GDD) ou neste `.md`.