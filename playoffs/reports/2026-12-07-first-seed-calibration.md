# No. 1 seed market calibration — December 7, 2026

## Problem

The Bills–Packers audit found a sound conditional game simulation starting from a
different probability than the displayed market quote. In the 4:07 PM EST snapshot,
the Bills' No. 1 midpoint was 57.5%, while the saved 20,000-season model gave 61.33%.
Source labels explained the difference but did not calibrate it away.

## Change

For the selected team, fit its unpriced remaining regular-season games to the actual
No. 1 seed quote before applying any picks. A bounded spread-point adjustment uses
20,000 common-random-number seasons per evaluation and independent validation.
Every subsequent baseline, scenario, leverage calculation, and path likelihood uses
that same effective snapshot. Selecting outcomes never changes the fitted prior.

Direct game prices, final scores, tie probabilities, team ratings, and hypothetical
postseason strength remain unchanged. Conditional outputs remain actual unweighted
shared-season counts, preserving one No. 1 seed per conference and the existing
tiebreaking and mathematical-clinch rules. No terminal likelihood-ratio adjustment
is used.

## Buffalo verification

| Check | Result |
| --- | ---: |
| Kalshi target | 57.500% |
| Source model, 20,000 seasons | 61.330% |
| Fitted training result | 57.525% |
| Independent validation, 50,000 seasons | 57.782% |
| Validation residual | +0.282 percentage point |
| Validation interval radius | 0.434 percentage point |
| Additional spread-point adjustment | −0.912991657 |

Only Buffalo's four unpriced games changed. Its Packers game, all other games,
all team ratings, and the accepted general futures-fit metadata were preserved.
Source restoration and cached replay reproduced their respective snapshots exactly.
The fitted training point is within 0.025 percentage point of the quote; independent
agreement is assessed within sampling error, not claimed as exact arithmetic equality.

| Packers outcome | Game probability | Conditional No. 1 chance |
| --- | ---: | ---: |
| Bills win | 57.0461% | 67.6267% |
| Bills lose | 42.6182% | 44.3467% |
| Tie | 0.3357% | 53.7900% |

The three 30,000-season branches average to 57.6587% using the unchanged game
probabilities. Against the 57.5% market target, a win adds about ten percentage
points and a loss subtracts about thirteen.

## Runtime and cache checks

- One preparation boundary supplies identical fitted inputs to the main, tree,
  and leverage workers. Replies from a previous team or input generation are rejected.
- The app retains immutable source inputs; refreshes cannot compound the adjustment.
- Identical-price quote-clock updates reuse the fit. Changed targets or game inputs
  reprepare it. A newly quoted game is locked even if its price is numerically unchanged.
- Complete saved own-team leaves remain valid because every adjusted game is forced
  at every leaf. Their path likelihoods and keys use the fitted snapshot. The old
  unpicked baseline is never reused across this adjustment.
- Worker recovery restarts preparation, and scenario setup precedes leverage requests.
- No quote, no adjustable games, a mathematical certainty, an unreachable bounded
  target, or failed independent validation keeps an explicit non-applied status.

The focused fitter anchors the selected team's No. 1 market. Other futures still
inform the original shared game model. Raw market midpoints are not assumed to be
a mutually consistent conference probability distribution, and this fit does not
claim to match every team's midpoint simultaneously.
