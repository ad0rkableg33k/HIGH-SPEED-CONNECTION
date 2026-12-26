// Every message the bot writes starts one line down, under its name.
// Hooked where discord.js builds message text, so it covers sends, replies, edits and DMs.
const { MessagePayload } = require('discord.js');

function pushDown(content) {
  // Leave alone: nothing to push, already pushed, a # heading, or no room under the 2000 limit.
  if (!content || /^(-\n|-$|#{1,3} )/.test(content) || content.length > 1998) return content;
  return `-\n${content}`;
}

const makeContent = MessagePayload.prototype.makeContent;
MessagePayload.prototype.makeContent = function () {
  const content = makeContent.call(this);
  // verbatim: someone else's words being replayed, so leave them exactly as typed.
  return this.options.verbatim ? content : pushDown(content);
};

module.exports = { pushDown };
