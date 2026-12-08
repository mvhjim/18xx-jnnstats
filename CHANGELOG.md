# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com), and versions follow [Semantic Versioning](https://semver.org).

## [0.39.0] - unreleased (test branch)

### Added
- **JNN-API 1.3: the live cards for a phone screen.** JNN-Engine can now play on a phone, where there is no room for this window beside it. So the live parts of the dashboard are offered in a compact form: *Since your last turn*, *Watch-outs*, *Threat radar*, the *Stock round helper* (one company per row) and the *Game-end clock*. This window's own cards are unchanged.

### Changed
- *Watch-outs* now says "pick your name under I am" without naming the ⋯ menu, so the same text also fits JNN-Engine.

## [0.38.2] - 2026-12-08

### Changed
- **Code made easier to read; nothing changes for players.**
  - The file is formatted with Prettier: one statement per line instead of long packed lines. A parser check confirms the program is exactly the same.
  - Every function has a one-line comment saying what it does, and the top of the file has a map of its sections.
  - Comments no longer refer to internal work-package codes.
  - Variables reused for a second purpose inside the drawing code now have their own names.
  - Two unused helpers are removed.
- The tool's name is written the same way everywhere: **18xx-JNNstats**.
- `CONTRIBUTING.md` has a code-style section, and the release steps now use the full commit hash.

## [0.38.1] - 2026-12-02

### Added
- **JNN-API 1.2:** `setMyName(name)` lets JNN-Engine store *I am* itself. In privacy mode it stores the real name, as the ⋯ menu does.

## [0.38.0] - 2026-12-02

### Added
- **Loans, shorts and takeovers** (1817 family), a new card under *Companies*:
  - **Company health:** each company's size, how many steps it is from the acquisition zone of the stock market, loans, interest due and treasury. It also shows what its president would pay if it were liquidated, and a verdict: safe, a few steps from the zone, cash short of the interest, no train, or already in a zone.
  - **Interest:** loans outstanding, the rate now and next, and what more loans taken or repaid would do to the rate.
  - **Loans over time:** a chart of each company's loans at the end of every round.
  - **Short positions:** each open short with the price it was opened at, the price now, the dividends paid on it, and the net result so far. Below it: closed shorts per player, and dividends paid on shorts over the game. Shorts carried into the surviving company of a merger are followed there.
  - **The takeover going on now:** in an Acquisition round, what is up for sale, why, the highest bid, what the buyer gets, what each share would be paid, and in a liquidation how much of the loans the president must cover.
  - **Mergers, conversions and takeovers:** every merger, conversion, liquidation and sale, with the round, the price, the bidder and what the shareholders got.
- **Watch-outs for the 1817 family:**
  - the train exported at the end of each operating round, and what it starts or rusts;
  - companies in or near the danger zones;
  - a company of yours with no train, or without the cash for its interest;
  - your open shorts;
  - the takeover in progress.
- **Learning mode:** explanations of the Merger and Conversion round and of the Acquisition round, glossary entries for the acquisition and liquidation zones and for liquidation, and plain words for the *offer* and *remove a station* moves.

### Fixed
- **1817 family: no emergency train buys.** In these titles a president never pays for a train: a company without one is liquidated at the end of its turn. The window no longer says a president must pay for a train or sell shares; it says the company will be liquidated.
- The engine's interest lines say "2 more loans" instead of "2 more loan".

### Tested
- 8 finished 1817 games, each at 16 points in the game:
  - every open short matched to the price it was opened at;
  - all 5 takeover auctions in progress that were found were read correctly;
  - the card drew without an error.
- Regression on 1846, 1862, The Old Prince 1871, 1849, 1830, 1889 and 1856: final scores exact and every card drawn.

## [0.37.4] - 2026-11-16

### Changed
- **Beside JNN-Engine:** while the JNN-Engine window is open, *Your turn, explained* no longer lists the possible moves (JNN-Engine lists them, each explained, next to its buttons) and says to make the move there. It switches by itself when JNN-Engine is opened or closed.

## [0.37.3] - 2026-11-16

### Added
- **Company profit and loss shows loan interest** in titles with loans (the 1817 family): a purple *Interest* part in the chart and an *Interest* column in the table, counted in *Kept after spending*.

### Tested
- 1817 on 4 more finished games: final scores exact, market, routes, replay and the cards all correct.

## [0.37.2] - 2026-11-15

### Fixed
- **What-if sandbox in games with undo and redo:** the list of moves that count was worked out with a simplified rule that could drop moves after a redo, so the replay could go off track. It now uses the rules engine's own undo handling, the same one the site uses when it loads a game. (`effectiveActions` in JNN-API works the same way.)

## [0.37.1] - 2026-11-15

### Added
- **JNN-API 1.1** (additions only): the board, route lines, stock market grid, round banner and *Your turn, explained* are available to other tools, so JNN-Engine draws them with the same code as JNN-stats.

## [0.37.0] - 2026-11-15

### Added
- **JNN-API 1.0:** the game reading and analysis are available to other tools as a small, versioned, read-only interface (`window.JNNStats`), described in [docs/API.md](docs/API.md). It is the base for JNN-Engine, so that tool uses the released JNN-stats code instead of a copy, and follows along when JNN-stats is updated.
- **Library mode:** with `window.__jnnLibrary` set before loading, the script only exposes the API (no window, no timers) and keeps its own state, so a JNN-stats window running from the same page is not affected.
- `version.js` now also carries the API version (`window.__xxApi`).

Nothing changes in the stats window itself.

## [0.36.2] - 2026-11-15

From a code review and a test batch across 17 titles (1817, 1822, 1830, 1846, 1848, 1849: Kingdom of the Two Sicilies, 1856, 1860, 1862, 1867, 1882, 1889, 18Chesapeake, 18CO, 18Ireland, 18MEX, The Old Prince 1871).

### Fixed
- **Shorts (1817):** a dividend a short seller pays (logged as "$-15 to …") was counted as income. It now lowers their dividend income in Where the money came from, Cash flow, the Learning report and the Decision score, and Money flow shows it as *Dividends paid on shorts*.
- **Money flow:** payouts of 1,000 or more to one player were cut in two, and money from shorting was left out; the total now matches Where the money came from in every title tested.
- **Route bonuses in brackets** (18Ireland's narrow gauge "F6-D6 (Narrow: £10)", 1822's "H5-G4-H1 (£40)") were read as part of the last stop: the map sketch dropped that stop, the route *why?* showed "?", and the money map lost that revenue.
- **Privacy mode:** after switching to another game in the window, players were numbered on from the previous game (Player 9, 10…); numbering now starts at Player 1 for each game.
- **Why did that happen?** now strips round names such as "Auction Round 1" correctly, and explains bids, auctions won, loans, mergers, nationalisation, exchanges and shorts.

### Changed
- **Faster:** the analyses behind the newer cards are worked out once per move instead of on every redraw, and charts below the screen are drawn when you scroll near them. A click that redraws the window takes about half as long.
- Decision score bars are narrower in a narrow window.
- The regression script reads route bonuses such as 1848's correctly.

## [0.36.1] - 2026-11-15

### Fixed
- **Amounts in lira ("L.") were misread** in titles such as 1849 and 1849: Kingdom of the Two Sicilies: the dot after the L was taken as a decimal point, so Money flow, the poster's best run, route *why?* sums and the Route mistakes check showed tiny numbers. All amounts are now read the same way.
- **Unlimited bank:** in titles where the bank never runs out (The Old Prince 1871), the header and the pressure gauge no longer call a negative bank "broken"; the header says *unlimited*.
- **Per-turn sell limit:** in titles that limit how much of one company you may sell in a turn (30% in The Old Prince 1871), the threat radar and the watch-outs no longer suggest dumps that are not allowed.
- **Your turn, explained** lists only companies that have floated (not ones still waiting to start), so it no longer warns that an unstarted company's president must pay for a train.
- Game-end conditions start with a capital letter, and the phase gauge reads "phase 4 of 6 (10H)".

### Added
- **Notes and tips for The Old Prince 1871 and 1849: Kingdom of the Two Sicilies** in Learn this title (How it differs, Rules of thumb) and in Your turn, explained: the PEIR, the Union Bank, H and + trains, tranches and branch companies; the company queue, hex trains and narrow gauge, the revenue-versus-price market rule, ports and the 20% last certificate.
- The primer and How it differs now show an unlimited bank and a per-turn sell limit when the rules engine has them.

## [0.36.0] - 2026-11-15

### Added
- **What-if lines** (Analysis): for one player, how much more (or less) they would have been worth had they kept the shares they sold (at the market price), or had the withholds in their companies been paid out, drawn as the gain against the real game round by round. Worked out from the log; knock-on effects are ignored, as the card says.
- **What-if sandbox** (Analysis): pick one of a player's decisions (payout or withhold, share sales and purchases, par, trains, tiles, stations, bids), change it (for payouts: pay out, withhold or pay half) or leave it out, and the site's own rules engine replays the rest of the game with every other move kept. The replay stops at the first move that is no longer legal, and the card compares player values and share prices with the real game at that moment. It runs in a copy in memory; the game is never touched.

## [0.35.0] - 2026-11-15

### Added
- **Decision score** (Analysis): a rough 0–100 score per player with six parts: share-sale timing, the share price growth of the companies they ran, how often those paid out, trains bought as president that were not lost to rust, dividends per money spent on shares, and their value against the leader. Shows each player's strongest and weakest part. It measures outcomes, not skill.
- **Style fingerprint** (Analysis): a radar chart of how each player played on seven axes (presidencies, shares bought, shares sold, concentration, paying out, cash held, trains bought), with a nickname for the strongest trait (Tycoon, Collector, Trader, Specialist, Dividend lover, Banker, Railway builder).
- **Career** (Analysis): one player across games. From their public 18xx.games profile (on request, not in privacy mode): finished games, wins, a placing score, the last 30 places and a table per title. From this browser: every finished game opened with 18xx-JNNstats is remembered locally (place, decision score, style), with a decision-score trend and their usual style. Nothing is sent anywhere.

## [0.34.0] - 2026-11-15

### Added
- **Score race** (Players & history, Result): player value round by round as an animated bar race at 1×, 2× or 4×. *Save as video* plays it once and saves a WebM file made by the browser itself; nothing is sent anywhere.
- **Game poster** (Result, Players & history): one picture of the game with the winner, the standings, the value lines, the best train run, the biggest climb and the trains bought. Copy it or save it as a PNG.
- **Train graveyard** (Trains & board): a tombstone for every time trains rusted or were removed, with the companies that lost them and the list price, and who was hit hardest. Handles titles like 1846 where obsolete trains rust after a company's last run.
- **Money map** (Trains & board): where on the board the run revenue was earned (each run's revenue shared over its stops by their value), with the top five places.
- **Company report cards** (Companies): a grade from A to E for each company from its share price growth, revenue per run and how often it paid out, plus its trains and presidents.
- **Pressure gauge** (Now in live games, Analysis in finished ones): bank, trains, certificate limit, phases and game end as gauges from green to red.
- **Ownership streamgraph** (Companies): the market value of player-held shares round by round, split by player or by company.

## [0.33.0] - 2026-11-15

### Added
- **Company timeline** (Companies): each company's life from start to close or merger, coloured by its president round by round, with payouts (dot), withholds (ring) and train purchases (▲), and the company a closed one merged into.
- **Market heat map** (Companies): how often a company stood on each square of the stock market at the end of a round, with the busiest price.
- **Market flight paths** (Companies): each company's path across the stock market, from par to now; on one-row markets the path runs down the page round by round. Tap a company to show only its path.
- **Rank bump chart** (Players & history, Result): everyone's place after each round.
- **Train flows** (Trains & board): every train purchase from train type to buying company to still running or gone.
- **Money flow** (Money): every dividend, private-company income and share sale in the log, from where it came from to the player who got it. The total matches *Where the money came from*.

## [0.32.0] - 2026-11-15

### Added
- Learning mode: tap a game-log line to see *why it happened* (price moves, payouts, withholds, train buys and rusting, sales, pars, presidency, floats, stations, tiles, private income, priority, rounds).
- Learning mode: *why?* next to each run in Routes & revenue, with each stop's value on the board, the sum, bonuses, and trains that count only their best stops.
- Learning mode: *Stations explained* card (Trains & board) with each company's stations, stations still to place and the full cities it cannot run through.

## [0.31.0] - 2026-11-15

### Added
- **Teaching moments** (Learning mode): the five to eight decisions and events that shaped the game, each with why it mattered: the first train of a type that rusted or obsoleted others and started a phase, the decisive lead change, the biggest one-round jump, the biggest withhold, the share sale that looked worst in hindsight, a price crash and the best run. Each has a ▶ replay link.
- **Replay with captions:** with Learning mode on, the Replay shows the teaching moment of the round on screen, and *◀ moment* / *moment ▶* jump between them. *Step through them in the Replay* in the Teaching moments card starts at the first one.
- **Learning report** (Learning mode): how the game went (or is going) for one player, with a tip for each point: final place and gap, where their income came from, withholds and trains bought as president, share sales against later prices, the certificate limit and presidencies taken over. Pick the player in the card.
- **🧭 Tour** (⋯ menu): a short guided walk through the most important cards. It starts by itself the first time Learning mode is switched on.

## [0.30.0] - 2026-11-15

### Added
- **📘 Learn this title** (⋯ menu or key L), four tabs:
  - **Primer:** the title's designer and setting, starting cash, certificate limit, market type, bank pool limit, how shares and companies work (capitalization, when you may sell, sell/buy order, how sales move the price, train obligation, home station), every train with its variants, price, count and what rusts it, every phase with its tile colours, train limit and ORs per set, how the game ends, and each private company's powers. All read from the rules engine, with links to the official rules and the 18xx.games wiki page.
  - **Concepts:** small illustrated cards for presidency, dumping, rusting (with this title's first rust), pay out or withhold (with real prices from this title's market), the certificate limit, emergency train buys, stations blocking cities, and shorts or train variants where the title has them. An ⓘ explanation links to its card.
  - **How it differs:** what this title does differently from 1830, read from the engine (capitalization, market type, selling rules, obsolete trains, variants, minors, loans, pool limit), plus hand-written notes.
  - **Rules of thumb:** tips for 1846, 1862 and 1817 and for most 18xx games, clearly marked as tips, not rules.

## [0.29.0] - 2026-11-15

### Added
- **Your turn, explained** (Learning mode, live games): one card that says who is to act and what the rules allow right now, in plain words, asked from the rules engine (for example *Issue shares*, *Lay or upgrade a tile*, *Place a station*). Moves are still made on the 18xx.games page; this window only explains. It also shows:
  - **Turn steps:** in an operating round, the company's steps (lay track → station → run trains → pay or withhold → buy trains) with the current one highlighted.
  - **Next-train preview:** what buying the next train changes: the new phase, the train limit and number of ORs, which companies lose trains to rust or obsolescence.
  - **Trains and money, company by company:** cash, trains, when they rust, how far each company is from the cheapest train, and about how many ORs of withholding would close the gap.
  - **Good to know in this title:** short notes on what is special in 1846, 1862 and 1817, plus how stations work.
- **Red flags** (Learning mode, with *I am* set): a company of yours about to lose all its trains, without train money, or that could be dumped on you, and being over the certificate limit, are outlined in red wherever they appear.

## [0.28.0] - 2026-11-15

### Added
- **Learning mode** (⋯ menu → 🎓 Learning: beginner or intermediate), the first part of a set of features for new players:
  - **ⓘ explanations** next to words such as phase, rust, president, certificate limit, bank pool and train status. They use this game's own numbers, for example which train rusts which in this title. *Got it* hides that ⓘ from then on.
  - **Explanation level:** *beginner* explains everything; *intermediate* only the less obvious terms (pool, obsolete, train limit, dumping…).
  - **Round banner** at the top of a live game: what kind of round it is, what can be decided in it, and what comes next, with the phase, train limit and next train for beginners.
  - **Glossary** (⋯ menu or key G): every term, searchable, with this game's numbers, and links to the title's official rules and its 18xx.games wiki page (taken from the rules engine's own metadata; nothing is fetched).
  - **Beginner layout** (⋯ menu): the essential live cards first and the rest folded away. Your own layout is kept, and the same button brings it back.

### Changed
- **Table headers wrap** onto two lines where needed, so tables keep fitting a half-screen window.

## [0.27.0] - 2026-11-15

### Added
- **Watch-outs** (live games, under Now): a short list of what is easy to miss right now, yours first once you pick *I am*: the next train rusting your trains or starting a new phase, a company of yours that needs your own cash for a train or cannot pay at all, the certificate limit, a presidency someone can take from you, a company that could be passed to you, and the bank breaking soon.
- **Threat radar** (live games): which companies can buy the next train and what that purchase does, rust ahead purchase by purchase, presidencies in play, who could be handed a company by a president selling, and who is close to the certificate limit.
- **Turn pacing** (Players & history): turns, typical and longest turn and total time per player, from the timestamps the site keeps, plus who the game is waiting on in a live game.
- **Market square explainer:** hover or tap a square of the stock market to see what its colour means and where the price goes from there, asked from the title's own rules engine.

### Fixed
- **Payout or withhold** table fits a half-screen window (shorter headers, tighter cells).
- **New cards keep their place** in a saved card layout (they used to be added at the end), and the *Train status* column in Corporations wraps.
- **Dark company colours** (such as NYC's) are brightened in the new cards so they stay visible in dark mode.

### Changed
- **README screenshots refreshed** for 0.26.0: the new player colours, the fixed tables and chart labels, the new menu, plus new pictures of the share card, the keyboard shortcuts and Follow the round.

## [0.26.0] - 2026-11-15

### Added
- **Privacy mode** (⋯ menu or key P): players are shown as Player 1, 2…, game numbers and chat are hidden, so a screenshot can be shared anywhere. It changes only what the window shows. Friends history is switched off while it is on, because profile pages show real names.
- **Post-game share card:** in a finished game, *copy share card* (in Result) copies one picture with the winner, the standings, the Player value chart and the badges.
- **Follow the round** (⋯ menu, on by default): in a live game the cards that matter in this kind of round move up into Now, just below the Now card: the stock round helper, stock market and valuation in a stock round; corporations, trains and routes in an operating round; minors and privates in an auction. They are marked *this round*, and your own card order is kept.
- **Colour-blind colours** (⋯ menu or key C): an Okabe-Ito player palette that stays distinguishable with the common kinds of colour blindness.
- **High contrast** (⋯ menu): brighter text, stronger lines and darker or whiter backgrounds.
- **Keyboard shortcuts** (key ? or ⌨ Keys in the menu): 1–9 jump to a section, H History, ← → step rounds in History, Esc closes or leaves History, R refresh, M menu, D dark/light, P privacy, C colour-blind, F follow the round, T top.

## [0.25.2] - 2026-11-15

### Fixed
- **Player colours stay the same all game.** They followed the engine's current player order, which some titles change during the game, so a player could change colour between rounds or in History mode. They now follow the seat order.
- **Wide tables at half-screen width:** the *Held by* column in Trains, phases & Bank and the *Trains* column in Corporations wrap instead of running off the card, and the Supply bar column is narrower.
- **Company profit and loss chart:** the company colour dots no longer overlap the company names.

### Added
- **Views section in the README:** a screenshot and a short description of every card and tab (including the live-game cards, the ⋯ menu, History and Compare), from finished 1846 and 1862 games with players shown as Player 1–4. Images are in `docs/views/`.

## [0.25.1] - 2026-11-13

### Changed
- **Slimmer top bar:** *I am*, the sound switch, *Half* / *Third* and dark/light mode moved into the *…* menu. The bar keeps refresh, history and the menu.

## [0.25.0] - 2026-11-13

### Added
- **Half and Third buttons** in the toolbar replace the layout toggle. *Half* uses the wide layout and moves the window to the right half of the screen; *Third* uses the narrow single-column layout and moves it to the right third. *Auto size* in the *…* menu goes back to choosing by window width.
- **Layout code** (*…* menu → *Layout code…*): your card order, collapsed cards, folded sections and dock for both the live and the review layout as one line of text you can copy, save or give to a friend. The code carries the version it was made with, and pasting one tells you if it is older or newer than the version you run. Unknown cards are ignored and new cards go to their usual place.
- **Dock:** the 📌 button on a card pins it (up to three) into a dock under the toolbar. The dock stays put while everything below scrolls, and can be hidden with one click.

## [0.24.2] - 2026-11-13

### Fixed
- **Cash flow heat grid** drew no coloured cells; it does now.

### Changed
- **Company profit and loss chart:** revenue ◆ is pink instead of white and shows its amount; company names carry the same colour dots as the other company cards.

## [0.24.1] - 2026-11-13

### Changed
- **Who holds what is interactive:** hover (or tap) a player or a company to light up its connections, dim the rest and show the percentages.
- **Triangles explained:** a key under Player value, Share price and Revenue says what they mean (blue: a new phase begins; red: a company closed or merged). The triangles are back on the new charts, with the event on hover.
- **Bigger chart text** on all charts, so axes stay readable on a laptop.
- **Train colours:** in games with train classes (1862) the Train purchases list and the Corporations trains column use the same Express / Freight / Local colours as Routes & revenue.

## [0.24.0] - 2026-11-13

### Changed
- **Better charts.** Player value, Share price and Revenue now use Apache ECharts (loaded from jsDelivr, pinned to one version and checked with an integrity hash; the earlier charts remain as the fallback if it cannot load). Phase changes are shaded as bands, lead changes are marked on the Player value chart, lines are labelled at their end, and a crosshair tooltip lists everyone at that point. Log scale and % change still work.
- **Company profit and loss** is a stacked bar chart (trains, tiles, tokens) with ◆ for revenue; the table is one click away.
- **Cash flow per player** is a heat grid (blue in, orange out) with the breakdown on hover; the table is one click away.
- **One-line takeaways** under Player value, Share price, Profit and loss and Cash flow.

## [0.23.1] - 2026-11-13

### Changed
- **Section bar wraps** onto a second row in narrow windows instead of scrolling sideways, and jumping to a section lands just below the sticky header so the bar stays usable.
- **Version, action count and update time moved into the *…* menu**; an update notice still shows in the toolbar when a newer version exists.
- **Compare moved into the *…* menu** (*Compare games…* opens it at the top of the page).
- **Where the money came from** uses stacked bars instead of pie charts.
- **Charts:** smaller axis text and tighter padding on Share price, Revenue and Portfolios.
- **Who holds what** is 50% taller.
- **Train history:** train types have a colour in the purchases list, and the text size matches the other cards (a style clash had shrunk every merged card's text).
- **Ownership over time:** company buttons instead of a drop-down.

## [0.23.0] - 2026-11-13

### Changed
- **Cards are grouped into sections** (Now, Companies, Trains & board, Money, Players & history, Analysis; a finished game opens with Result first). Sections collapse and remember it; cards still move and collapse inside their section.
- **Related cards are merged into one card with tabs:** Standings (with Score range, Badges, Report; called Result when the game is over), Decisions review (payout or withhold, withholds in detail, hindsight, share sales, route mistakes), Train history, Compare (another game, friends), Board and replay (with the tile-lay map), Company profit and loss (with track spending) and Stock market (with last round's moves).
- **New card order** for live games (what you need on your turn first, analysis last) and for finished games (the result and the story first).
- **Sticky scoreboard and section bar** in the header: every player's value with the change since the last round, and one-tap jumps to each section.
- **Long introductions fold** behind a *more* link, leaving one sentence per card.
- **Colour and type:** company names in tables always get their company swatch, player names their dot; figures use tabular digits; long tables keep their header row in view.
- Your saved card order from earlier versions is reset once (the structure changed); *reset layout* restores the defaults.

## [0.22.0] - 2026-11-12

### Added
- **Compare up to four games:** the compare card takes one to three other game numbers (separated by spaces); the table and the "how the games ran" rows get a column per game, and the chart follows one player across all of them.
- **Friends over time:** *Load history* reads the public profile pages of the players in this game (scores only, nothing is replayed) and shows a head-to-head record for every pair, every game the same players finished together with winners marked, a final-score chart for progress game after game, and for a running game a pace benchmark (heading for vs usual final). A switch limits it to this title or all titles.

## [0.21.0] - 2026-11-12

### Added
- **Company profit and loss:** per company, revenue, paid out, kept, and spending on trains, tiles and tokens.
- **Cash flow per player:** money in and out for each player in each round.
- **Ownership over time:** who held how much of a company, round by round (pick the company).
- **Who holds what:** a graph joining players to the companies they own, line thickness by stake.
- **President changes:** every change of president, and when.
- **Tile-lay map:** every built hex coloured by the company that laid the latest tile, with counts and upgrades on hover.
- **Market movement:** how share prices moved in the latest round.
- **Rust and obsolescence radar:** which running trains rust or go obsolete, when, and which companies (and how much of their last run) are hit.
- **Priority deal tracker:** who had priority deal in each stock round and what they did first.
- **Game-end clock:** how close the game is to ending, by every route.
- **Game info:** a *Rules now* row with the current phase's train limit, allowed tiles and operating rounds.

## [0.20.0] - 2026-11-12

### Added
- **Replay, move by move:** *◂ move* and *move ▸* step through each round one move at a time (tiles laid, tokens placed, train buys, share trades, route runs), with the board built up as it happened and the move shown above the map.
- **Key moments → Replay:** *▶ replay* on a moment jumps the Replay to that round.
- **Route checks are kept:** results of *check best* and *check the whole game* are saved in your browser per game, so they survive a reload.
- **Better route on the map:** when a run missed money, *show on map* draws the auto-router's best routes as dashed amber lines.
- **Route mistakes:** per player, how many checked runs were below the best, the money missed and the worst miss.
- **Dividend decisions in hindsight:** an estimate for each withhold of what the president gave up against how the price moved compared with the usual move after a payout.
- **Share-sale timing:** each sale against the price six rounds later, with a net per player.
- **Post-game report:** a short summary (result, lead changes, biggest swing, badges) with a *copy as text* button for chat.

## [0.19.0] - 2026-11-12

### Added
- **Key moments** now also list big share-price crashes, companies that close or merge, and each company's first token (the list shows 14 first, with *show all*).
- **Withholds in detail:** for each withhold, what a payout would have given every shareholder, using who held shares that round.
- **Valuation:** market value, book (treasury plus trains at list price) and value ÷ book.
- **Score range:** three scenarios (cautious, current pace, best case) with the ranking in each.
- **Charts:** *normal / log scale / % change* switch for Player value and Share price.
- **Map sketch:** a *Heat* button shows which hexes were run through most over the whole game.
- **Layout switch (▯):** turn the single-column layout for narrow windows on or off.

### Changed
- **Badges:** a badge only appears when there is a clear winner (no ties), and the runner-up is shown.
- **Train timing:** trains are counted for whoever presided over the company when each was bought.

## [0.18.0] - 2026-11-12

### Added
- **Route efficiency for the whole game:** *check the whole game* in Routes & revenue runs the auto-router check over every run in turn, with a progress count and a stop button, and sums up how much was left on the table (about 15 seconds per run, so it can take a while; you can leave it running).
- **Withholding vs paying out:** per company, how often it withheld, the revenue it kept, its longest withhold streak, and how its share price moved in those rounds against the rounds it paid.
- **Train timing:** per player and per company, who bought which trains and when (as a share of the way through the game), what they spent, and what is held now.
- **Badges:** comeback, most time in the lead, dividend king, biggest seller, longest withhold streak, best single run, train baron.
- **Share view (🔗):** copies a link that opens the game with your card order and collapsed cards. It carries no names or other data.
- Pie charts: fixed size, and hovering a slice shows what it is.

## [0.17.0] - 2026-11-12

### Added
- **Compare with another game:** type a second game number (same title, same engine version) to see both games together: final or current values per player (with the same friends lined up), a value chart with both games lined up by how far through each one is, and a table of how the games ran: operating rounds, revenue, dividends, train spending, phase timing and when each train type was first bought. The second game is loaded read only and is not stored.

## [0.16.0] - 2026-11-12

### Added
- **Route efficiency** in *Routes & revenue*: press *check best* on a company's run (or *check every company in this round*). The tool replays the game to just before that run, lets the site's own auto-router find the best routes it can, and shows whether the run matched it or how much was left on the table. It takes about 15 seconds per company, runs only when you ask, and never touches the real game. The auto-router may not find the true maximum, so read "best found" as a good yardstick, not a verdict.

## [0.15.0] - 2026-11-12

### Added
Six new cards, all read from the engine's own log and the value history (no extra requests):
- **Track spending vs revenue:** per company, tiles laid, tokens placed, what they cost, and the revenue the company has run against it.
- **Where the money came from:** a pie per player: dividends, private companies' income and share sales.
- **Valuation:** share price against the last three payouts per share, with yield per OR and payback in ORs.
- **Train purchases:** who bought which train, from the depot or another company, and the price against the first depot price.
- **Key moments:** lead changes, the biggest value swings and the best single run, each with a ↗ link to the game at that moment.
- **Score range** (live games): value now, and a rough low to high range after the expected number of remaining ORs, with the likely ranking.

## [0.14.0] - 2026-11-12

### Added
- **Replay** card: play or scrub through the whole game. The board shows the tiles (with tile numbers) and company tokens as they stood after each round, every company's routes in operating rounds, the standings, share prices, and a value chart with a moving marker. Speed: slow, normal, fast.
- **Map sketch:** tile numbers, company tokens in cities, and an *All* button that draws every company's routes at once (in company colours). *Copy as image* works for both.

## [0.13.0] - 2026-11-12

### Added
- **Charts:** click a name in a chart legend to show only that line (click again for all). Phase changes (blue ▲) and companies that close or merge (red ▲) are marked along the time axis; hover for the text.
- **Routes & revenue:** "= same" marks a train that ran the same stops as in the company's previous run, and ▲/▼ shows the change in the company's revenue. A *copy as image* button under the map sketch copies the map and routes as a picture.
- **Game log:** filter by kind of line (Stock, Revenue, Track, Trains, Auctions) and by company.
- **Minors & private companies:** each private shows its ability text from the engine.
- **Game info** card at the very bottom (collapsed): development stage, optional rules, play style, pinned version and how the game ends.
- **Text size:** A− / A+ in the ⋯ menu.
- **Narrow windows:** tighter single-column layout under about 720 px wide (new, may be revised).

## [0.12.2] - 2026-11-12

### Changed
- The Player value, Company revenue and Share price charts are 25% taller (Standings grows with Player value, which sits beside it).
- The Portfolios chart has less empty space on its right side.

## [0.12.1] - 2026-11-12

### Added
- **One-click update:** when a newer version exists, the note in the header reads "⬆ vX available, click to update". Clicking loads that version into the same window straight away, without waiting for the 12-hour cache. It lasts until you reload the game page; the bookmark itself is not changed. (The click only works from this version on; older versions still link to the changelog.)

## [0.12.0] - 2026-11-12

### Added
- **Routes & revenue:** *Show the routes on a map sketch* draws the board's hex grid (laid tiles as colours, cities, towns and off-board hexes marked) and joins the stops of a chosen company's trains, one colour per train, so a route is easy to match against the real map. It uses the same hex positions as 18xx.games, so it works for every title the engine supports.

### Changed
- Chart axis labels (Player value over time, Company revenue per operating round, Share price, portfolios) are larger and easier to read.
- The window opens in the dark theme by default. The ☾/☀ button still switches, and your choice is remembered.

### Tests
- `tests/regression.js` also reports how many route stops are found on the map sketch.

## [0.11.1] - 2026-11-12

### Changed
- **Routes & revenue** sits right below *Trains, phases & Bank* by default. A layout saved in 0.11.0 is moved once; after that your own order is kept.
- **Routes & revenue** (1862): a coloured glyph before each train shows its class: 🔵 express, 🟠 freight, 🟢 local.
- **Light theme** is a notch softer, in a neutral cream with a slight green-brown tint, instead of near-white.

## [0.11.0] - 2026-11-12

### Added
- **Routes & revenue** card: pick an operating round and see every company's trains, the revenue of each, the stops it ran (as the engine logs them) and whether the company paid out or withheld. It follows the history slider.
- **Game log:** every line has a small ↗ link that opens 18xx.games at that exact move.
- **Pinned games:** the header shows "pinned to version …" when the site has frozen the game to an older version of the rules.

### Tests
- `tests/regression.js` now also compares bank cash, phase and the game-end trigger with the engine itself at six points in each game, and checks that the Routes table matches the log.

## [0.10.2] - 2026-11-12

### Changed
- **Game end** tile: the list of ways the game can end is folded away under *How the game can end*, so the narrower Now tile stays compact.

## [0.10.1] - 2026-11-12

### Changed
- **Now** is half width and shares the top row with **What just happened**, both the same size.
- **Game end:** the bank estimate is now labelled as a pace-based guess, and the tile lists every way the game can end, in the engine's own words, with how many trains away a trigger train is (for example the train that makes LNER form in 1862).
- **Trains & phases** is now **Trains, phases & Bank**, and the *Held by* column shows each company's colour. (A saved layout keeps its place for the renamed section.)
- **Portfolios:** every player is drawn on the same value scale, so portfolios can be compared by flicking between players.

## [0.10.0] - 2026-11-12

### Added
- **History mode (⏱):** a slider in the header that takes the whole window back in time. Pick a round and every tile shows the game as it was at the end of that round (standings, corporations, trains and phases, bank, market grid, game log and so on). Paused and read only; *back to now* returns. The numbers at a chosen round are the same as the Player value chart's for that round (checked on a finished 1862 game).

## [0.9.3] - 2026-11-12

### Changed
- **Stock ticker:** a closed company now says what became of it: "merged into X" (X is the survivor) or "acquired by X", read from the game's own log. Plain "closed" stays when nothing absorbed it. Checked on 1862 and 1817 games.
- **Standings** and **Player value over time** have the same height when side by side (and grow together if there are many players). The same goes for any two sections in a row.
- **Trains & phases:** bank cash joins the row of tiles (bank cash, trains left, next train, next phase, next rust), and the trains still to come, the initial offering and the market shares sit side by side below it.

## [0.9.2] - 2026-11-12

### Changed
- **Bank & depot** is now the top of *Trains & phases* instead of a section of its own.
- *Corporations* sits directly under *Portfolios*; *Minors & private companies* and *Tile manifest* stay at the bottom and start collapsed. (If you saved your own layout, press ⋯ → Reset layout once to get the new order.)

## [0.9.1] - 2026-11-12

### Added
- **copy as image** in Standings: the ranking and the Player value chart as a picture, to paste into Discord or similar (saves a PNG file instead if the browser blocks the clipboard).
- **Game log** lines carry the acting player's colour and name in a column on the left; your own lines are highlighted.

### Changed
- *Player value over time* now sits beside *Standings* by default, and sections wrap two to a row on narrower windows too.

### Fixed
- **Reset layout** no longer doubles the ▾ and ⠿ icons on the section headers.

## [0.9.0] - 2026-11-12

### Added
- **Game log** section with a round slider: read the whole game round by round, search the full log, and jump to your own last move. Available in finished games (where the live log was never shown) and in live games.

## [0.8.0] - 2026-11-12

### Added
- **Light/dark toggle** (☀ / 🌙) at the top; the choice is remembered. Light mode checked on all sections.
- **Compact header:** icon toolbar, a **⋯** menu for opening another game and resetting the layout, and the header shrinks when you scroll.
- **Sticky first column** in wide tables so names stay visible when scrolling sideways.
- **copy as text** in Standings.
- **Window position and size are remembered**; the round is in the window title.
- **"New version available"** note, via `version.js`.
- **"I am" is picked automatically** from the logged-in name in the page header when it matches exactly one player.
- `tests/` folder with a regression script (exact scores against official results) and a live-play simulation.

### Changed
- *Since your last turn* is now a tab inside *What just happened* and hidden when empty.
- Thousands separators everywhere; a negative bank shows as "−$2,139" with a *broken* label.
- Single-row market grids wrap into even rows. "Player" column header is left-aligned.

## [0.7.1] - 2026-11-12

### Fixed
- Titles with a non-human "player" (the Union Bank in The Old Prince 1871) no longer show it as a ranked player; a note says what it holds.

### Added
- Ko-fi link in the README and the GitHub sponsor button.
- Tested on 36 more finished games (The Old Prince 1871, 1877: Stockholm Tramways, 1849: Kingdom of the Two Sicilies): all final scores match the official results.

## [0.7.0] - 2026-11-12

### Added
- **Stock market** section: the title's own market grid (single-row or multi-row), every company on its square, price zones with a legend, your own companies outlined, and in a live operating round a dashed marker for where the acting company goes if it pays out or withholds. A slider steps through earlier rounds. Checked against the engine on live and finished games of 15 titles.
- **Bank & depot** section: bank cash, the trains still to come in order, trains in the bank pool, shares left in the initial offering and the market.
- **Tile manifest** section (collapsed by default): tiles left by colour, with colours the phase does not allow yet dimmed.
- **Since your last turn** section: the log lines after your own last move.
- **Hover linking:** hover a company anywhere and it is highlighted in every table, chip and the market grid.
- **Live movement:** chips glide from the old holder to the new one when shares or trains change hands; rusted trains fade out.
- **Your turn:** a green frame around the stats window, in addition to the title marker and sound.
- The player and company that are to act now are highlighted in Standings and Corporations.

### Changed
- README: security section, tested-titles table, the new sections.

## [0.6.0] - 2026-11-12

### Added
- **Now** section for games in progress: who is to act and for which company, the order of the round with who has gone, operating rounds left in the set, and the priority deal.
- **I am…** selector: your row, name and line are highlighted everywhere, with a personal tile (value, rank, gap, cash, certificate room).
- **Your-turn signal:** the window title shows ● when it is your turn, with an optional sound (🔔 button).
- **What just happened:** the latest moves in plain words, with new ones marked since you last looked.
- **Stock round helper:** shares left in the IPO and market, last dividend per share, yield, presidency warnings, and a **price preview** of where the share price goes if a company pays or withholds (from the engine's own stock market rules).
- **Train rush** tile: whether the companies still to act could buy enough trains to trigger the next phase, and what would rust or become obsolete.
- **Game end** tile: the title's end conditions, whether one has triggered, and an estimate of operating rounds left before the bank breaks.
- Certificate room per player, and a note when the certificate limit has changed.
- Loans per company against the maximum, interest due, and the current and next interest rate (1817 family).
- Numbers that changed since the last update flash briefly.
- "Updates paused" banner in the stats window when the game page is reloaded or closed.

### Changed
- **Instant updates:** the window listens on the site's own live channel instead of downloading the game every 10 seconds, and applies only the new moves instead of replaying the whole game. A typical update takes about 30 ms instead of 1–5 seconds. Undo and redo trigger a full replay.
- **Verified every round:** at the end of each round the whole game is replayed from scratch and compared with the live numbers; the header shows "✓ verified at …".
- "Buy cheapest train" replaces "Can buy next?": it considers the bank pool, and says when a purchase would be an **emergency buy** with the president's cash, or when a loan is possible.
- Obsolete trains get their own column and warning, separate from rusting.
- A new company that has not operated yet shows "⚠ needs trains" instead of the red "⚠ no trains".

### Documentation
- Updates through the bookmark can take about 12 hours to reach everyone; the README and CONTRIBUTING now say so, with a way to pin a version for immediate use.

### Fixed
- Clicking the bookmark a second time left the old copy running and could empty the history charts.

## [0.5.0] - 2026-11-12

### Added
- **Other** layer in portfolios and an *Other* column in the holdings table, for anything a title counts in player value beyond shares, cash and private companies (such as auction bids or debts). Portfolio totals now always equal player value.

### Changed
- Renamed to **18xx-JNNstats** everywhere, including the window header and messages.
- The README lists how many games and titles were tested instead of individual game numbers, so players' nicknames aren't exposed.
- Compatibility tested on 46 games across 19 titles; all 31 finished games replay with exact final scores.

## [0.4.0] - 2026-11-12

### Added
- Made for half a screen: the stats window opens on the right half of the screen, so the game keeps the left half. A **Half screen** button puts it back there if it has been moved.
- Every section can be collapsed (▾) and moved: drag it by the ⠿ handle, or use ▲ ▼.
- The layout is remembered in your browser, separately for **live games** and **reviews** of finished games. Live games start with Trains & phases and Corporations at the top. **Reset layout** restores the defaults.

### Changed
- Tighter spacing and shorter charts, so more fits in a half-screen window.
- Your scroll position is kept when the window refreshes.

## [0.3.1] - 2026-11-12

### Fixed
- The layout no longer overflows sideways in narrow windows.
- Closed companies are listed last in the stock ticker.
- The bookmark always asks for a fresh copy of the script, so the browser's cache can't hold back updates. If you added the bookmark before this change, replace its URL with the new line from the README.

## [0.3.0] - 2026-11-12

### Added
- Moved to GitHub. The bookmark is now a short loader you add by hand; it fetches the newest `stats.js` from this repository through jsDelivr, so updates reach everyone automatically.
- Version number, author credit (jimiste) and a link to this repository in the stats window's header.
- Licensed under the GNU General Public License v3.0 or later.

### Changed
- The bookmark opens the stats window during the click, so pop-up blockers allow it even though the script arrives a moment later.

## [0.2.1] - 2026-11-12

### Added
- Archived games: 18xx.games deletes their moves, so the window now explains this and shows the stored final result instead of an empty game.

### Fixed
- Private companies held at the end of a game (for example 1817's Major Mail Contract) were missing from portfolio totals.

## [0.2.0] - 2026-11-12

### Added
- Stock ticker with price change since the previous round and a trend line per company.
- Portfolios: each player's holdings over the game as a stacked chart, including private companies and cash; short positions shown below zero.
- Holdings table with president markers and short positions.
- Minors (e.g. 1846's Big 4 and Michigan Southern) in the revenue chart and an ownership timeline for minors and private companies.
- Loans column for titles with company loans (1817 family).
- Box in the header to open any game by number or link; each title's rules are loaded on demand.
- Exact per-round share prices and holdings, recorded while the game is replayed.

## [0.1.1] - 2026-11-12

### Added
- Separate marker for half payouts in the revenue chart.

### Fixed
- Near-black company colours (e.g. 1846's NYC) were invisible on a dark background.

## [0.1.0] - 2026-11-12

### Added
- First version: standings, player value over time, revenue per OR, share prices, trains and phases, rust warnings, corporations table, live refresh every 10 seconds.
- Per-title settings, starting with 1862.
