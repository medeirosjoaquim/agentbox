# fix-off-by-one

`range(n)` in `src/range.js` must return `[0, 1, ..., n-1]`, but it returns one number too many. Fix it so `range(3)` gives `0,1,2`.
