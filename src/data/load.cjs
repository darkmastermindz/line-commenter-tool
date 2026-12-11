'use strict';

module.exports = function loadBundledDataFiles() {
    return {
        catalog: require('./linguist-catalog.json'),
        overlay: require('./comment-overlay.json'),
        policy: require('./language-policy.json'),
    };
};
