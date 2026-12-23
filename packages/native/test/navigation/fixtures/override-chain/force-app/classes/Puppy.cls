public class /*@Puppy*/Puppy extends Dog {
	public override String /*@Puppy.sound*/sound() {
		return 'yip';
	}
	public override String /*@Puppy.describe*/describe() {
		return 'small ' + super./*@site.superDescribe*/describe();
	}
}
