trigger AccountTrigger on Account (before insert, after update) {
    AccountHandler.run(Trigger.new);
}
