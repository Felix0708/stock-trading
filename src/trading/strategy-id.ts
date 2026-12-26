"use strict";
const SELECTIVE = "LA-4H-SELECTIVE-1.2";
const DAILY = "LA-1D-RTH-1.0";
const selectiveStrategy = id => [SELECTIVE, DAILY].includes(id);
module.exports = { SELECTIVE, DAILY, selectiveStrategy };
