const notificationQueue = require('./notificationQueue');

// Backwards-compatible wrapper exporting notificationQueue helpers
module.exports = {
  WISH_QUEUE_NAME: notificationQueue.DISPATCH_QUEUE_NAME,
  wishQueue: notificationQueue.dispatchQueue,
  scheduleWishJob: (wish) => notificationQueue.scheduleDispatchInRedis('wish', wish),
  removeWishJob: (wishId) => notificationQueue.cancelDispatchInRedis('wish', wishId),
  ...notificationQueue,
};
