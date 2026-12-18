'use strict';

/** CLIから明示確認付きでサムネイル機能だけを有効にする入口。 */
const specs = {
  'thumbnailMode.enable': {
    permission: 'write',
    noApproval: true,
    description: 'サムネイルプラグインだけをliveにする。CLIではthumbnailの確認語が必要',
    params: {
      confirmName: { type: 'string', required: true, max: 32, emptyError: 'confirm-name' }
    }
  }
};

function runs(S) {
  const { setMode } = S;
  return {
    'thumbnailMode.enable': function (params, ctx) {
      if (params.confirmName !== 'thumbnail') return { ok: false, error: 'confirm-name' };
      return setMode({ id: 'thumbnail', mode: 'live', confirmName: 'thumbnail' }, ctx, 'thumbnailMode.enable');
    }
  };
}

module.exports = { specs, runs };
