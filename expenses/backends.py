from django.contrib.auth import get_user_model
from django.contrib.auth.backends import ModelBackend
from django.db.models import Q

UserModel = get_user_model()

class EmailOrUsernameModelBackend(ModelBackend):
    def authenticate(self, request, username=None, password=None, **kwargs):
        if username is None:
            username = kwargs.get(UserModel.USERNAME_FIELD)
            
        # Use .filter() instead of .get() to prevent MultipleObjectsReturned crashes
        if username is None or password is None:
            return None

        # Exact username match first, then email. Active accounts win, so an old
        # unverified sign-up with the same email can't block the real account.
        matching_users = UserModel.objects.filter(
            Q(username__iexact=username) | Q(email__iexact=username)
        ).order_by('-is_active', 'id')

        if matching_users.exists():
            for user in matching_users:
                if user.check_password(password) and self.user_can_authenticate(user):
                    return user
        else:
            # Run the password hasher once to prevent timing attacks if no user is found
            UserModel().set_password(password)
            
        return None