import datetime
import html
import io
import json
import logging
import secrets
import zoneinfo

import openpyxl
from django.conf import settings
from django.contrib.auth import login, update_session_auth_hash
from django.contrib.auth.decorators import login_required
from django.contrib.auth.hashers import check_password
from django.contrib.auth.models import User
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError
from django.core.mail import send_mail
from django.core.management import call_command
from django.core.validators import URLValidator, validate_email
from django.db.models import Case, F, FloatField, Q, Sum, Value, When
from django.http import FileResponse, HttpResponse, JsonResponse
from django.shortcuts import get_object_or_404, redirect, render
from django.utils import timezone
from django.utils.translation import gettext as _
from django.views.decorators.http import require_POST
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from reportlab.lib import colors
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

from .forms import CustomRegistrationForm, ExpenseForm
from .models import (
    OTP_MAX_ATTEMPTS,
    OTP_TTL_MINUTES,
    Contact,
    EmailVerificationOTP,
    Expense,
    SocialLedger,
    UserProfile,
    generate_otp_code,
)
from .rates import get_live_exchange_rates, to_cny

logger = logging.getLogger(__name__)

CURRENCY_SYMBOLS = {'CNY': '¥', 'USD': '$', 'EUR': '€', 'MAD': 'د.م.', 'SGD': '$'}


def health_check(request):
    return JsonResponse({"status": "ok"})


class PreventPasswordReuseValidator:
    def validate(self, password, user=None):
        if user and user.pk and check_password(password, user.password):
            raise ValidationError(
                _("For your security, you cannot use your current password. Please choose a new one."),
                code='password_reused',
            )

    def get_help_text(self):
        return _("Your new password cannot be the same as your current password.")


def _user_default_currency(user):
    profile = getattr(user, 'profile', None)
    return (profile.default_currency if profile and profile.default_currency else 'CNY')


def _display_multiplier(display_currency, rates):
    """Multiplier that turns a CNY amount into ``display_currency``."""
    if display_currency == 'CNY':
        return 1.0
    rate = rates.get(display_currency)
    return 1.0 / rate if rate else 1.0


def _live_cny_case(currencies, rates):
    """SQL CASE converting each row's amount to CNY with today's rates.

    Built for every currency the user actually has (not just 5 hard-coded ones);
    unknown currencies fall back to the amount_in_cny stored at save time.
    """
    whens = [When(currency='CNY', then=F('amount'))]
    for code in currencies:
        if code and code != 'CNY' and rates.get(code):
            whens.append(When(currency=code, then=F('amount') * Value(rates[code])))
    return Case(*whens, default=F('amount_in_cny'), output_field=FloatField())


def _row_amount_in_cny(exp, rates):
    if exp.currency == 'CNY' or rates.get(exp.currency):
        return to_cny(exp.amount, exp.currency, rates)
    return float(exp.amount_in_cny or exp.amount)


@login_required
def quick_entry(request):
    if request.method == 'POST':
        form = ExpenseForm(request.POST, request.FILES)
        if form.is_valid():
            expense = form.save(commit=False)
            expense.user = request.user
            expense.save()

            exp_month = str(expense.date)[:7]
            display_currency = request.POST.get('currency', 'CNY')
            return redirect(f'/dashboard/?display_currency={display_currency}&month={exp_month}')
        else:
            # FORCE Django to tell us exactly what is wrong
            return JsonResponse({"error": True, "messages": form.errors}, status=400)

    else:
        form = ExpenseForm()
    return render(request, 'expenses/entry_form.html', {'form': form})


@login_required
def dashboard(request):
    live_rates = get_live_exchange_rates()

    display_currency = (request.GET.get('display_currency') or '').upper()
    if not display_currency or display_currency == 'NULL':
        display_currency = _user_default_currency(request.user)

    currency_symbol = CURRENCY_SYMBOLS.get(display_currency, display_currency)
    display_multiplier = _display_multiplier(display_currency, live_rates)

    base_qs = Expense.objects.filter(user=request.user, is_deleted=False)
    user_currencies = set(base_qs.values_list('currency', flat=True).distinct())

    expenses_qs = base_qs.annotate(
        live_cny_amount=_live_cny_case(user_currencies, live_rates)
    ).annotate(
        display_amount=F('live_cny_amount') * Value(display_multiplier)
    ).order_by('-date', '-id')

    search_query = request.GET.get('search', '').strip()
    if search_query:
        expenses_qs = expenses_qs.filter(
            Q(category__icontains=search_query) |
            Q(project__icontains=search_query) |
            Q(notes__icontains=search_query) |
            Q(payment_method__icontains=search_query)
        )

    selected_month = request.GET.get('month')

    if selected_month == 'all':
        filtered_expenses = expenses_qs
    elif selected_month:
        try:
            year, month = map(int, selected_month.split('-'))
            filtered_expenses = expenses_qs.filter(date__year=year, date__month=month)
        except ValueError:
            filtered_expenses = expenses_qs
    else:
        current_year = timezone.now().year
        current_month = timezone.now().month
        filtered_expenses = expenses_qs.filter(date__year=current_year, date__month=current_month)
        selected_month = f"{current_year}-{current_month:02d}"

    total_spent = filtered_expenses.aggregate(total=Sum('display_amount'))['total'] or 0

    top_category_data = (
        filtered_expenses.values('category')
        .annotate(cat_total=Sum('display_amount'))
        .order_by('-cat_total')
        .first()
    )
    highest_category = top_category_data['category'] if top_category_data else "None"

    distinct_dates = filtered_expenses.values('date').distinct().count()
    daily_average = (total_spent / distinct_dates) if distinct_dates > 0 else 0

    category_breakdown = (
        filtered_expenses.values('category')
        .annotate(total=Sum('display_amount'))
        .order_by('-total')
    )
    chart_labels = [item['category'] for item in category_breakdown]
    chart_data = [float(item['total']) for item in category_breakdown]

    # Bypasses SQLite completely to guarantee new months always appear in the dropdown
    raw_dates = Expense.objects.filter(user=request.user, is_deleted=False).values_list('date', flat=True)
    available_months = sorted(list(set(datetime.date(d.year, d.month, 1) for d in raw_dates if d)), reverse=True)

    context = {
        'expenses': filtered_expenses[:50],
        'total_spent': total_spent,
        'highest_category': highest_category,
        'daily_average': daily_average,
        'selected_month': selected_month,
        'available_months': available_months,
        'chart_labels': chart_labels,
        'chart_data': chart_data,
        'search_query': search_query,
        'display_currency': display_currency,
        'currency_symbol': currency_symbol,
    }
    return render(request, 'expenses/dashboard.html', context)

@login_required
def trust_vault(request):
    live_rates = get_live_exchange_rates()

    display_currency = (request.GET.get('display_currency') or '').upper()
    if not display_currency or display_currency == 'NULL':
        display_currency = _user_default_currency(request.user)

    currency_symbol = CURRENCY_SYMBOLS.get(display_currency, display_currency)
    display_multiplier = _display_multiplier(display_currency, live_rates)

    ledgers = list(
        SocialLedger.objects.filter(user=request.user, is_deleted=False)
        .select_related('contact')
        .order_by('-date', '-id')
    )

    # Convert individual ledger amounts for display
    for ledger in ledgers:
        ledger.display_amount = float(ledger.amount) * display_multiplier

    # Calculate base totals and convert them
    base_total_lent = sum(l.amount for l in ledgers if l.transaction_type == 'LENT' and not l.is_settled)
    base_total_borrowed = sum(l.amount for l in ledgers if l.transaction_type == 'BORROWED' and not l.is_settled)

    total_lent = float(base_total_lent) * display_multiplier
    total_borrowed = float(base_total_borrowed) * display_multiplier
    net_balance = total_lent - total_borrowed

    context = {
        'ledgers': ledgers,
        'total_lent': total_lent,
        'total_borrowed': total_borrowed,
        'net_balance': net_balance,
        'display_currency': display_currency,
        'currency_symbol': currency_symbol,
    }
    return render(request, 'expenses/trust_vault.html', context)

@login_required
def save_ledger(request):
    if request.method == 'POST':
        ledger_id = request.POST.get('ledger_id')
        contact_name = (request.POST.get('contact_name') or '').strip()
        transaction_type = request.POST.get('transaction_type')

        amount_str = (request.POST.get('amount') or '0').replace(',', '')
        try:
            amount = float(amount_str)
        except ValueError:
            amount = 0.0

        # Reject incomplete submissions instead of crashing or saving junk rows.
        if not contact_name or amount <= 0 or transaction_type not in ('LENT', 'BORROWED'):
            return redirect('trust_vault')

        entry_date = request.POST.get('date') or datetime.date.today()
        due_date = request.POST.get('due_date') or None

        contact = Contact.objects.filter(user=request.user, name__iexact=contact_name).first()
        if not contact:
            contact = Contact.objects.create(user=request.user, name=contact_name)

        if ledger_id:
            ledger = get_object_or_404(SocialLedger, id=ledger_id, user=request.user)
            ledger.contact = contact
            ledger.transaction_type = transaction_type
            ledger.amount = amount
            ledger.date = entry_date
            ledger.due_date = due_date
            ledger.description = (request.POST.get('description') or '')[:255]
            if request.FILES.get('receipt'):
                ledger.receipt = request.FILES.get('receipt')
            ledger.save()
        else:
            SocialLedger.objects.create(
                user=request.user, contact=contact,
                transaction_type=transaction_type,
                amount=amount,
                date=entry_date,
                due_date=due_date,
                description=(request.POST.get('description') or '')[:255],
                receipt=request.FILES.get('receipt')
            )
    return redirect('trust_vault')

@login_required
def export_monthly_report(request):
    display_currency = (request.GET.get('display_currency') or 'CNY').upper()
    live_rates = get_live_exchange_rates()
    display_multiplier = _display_multiplier(display_currency, live_rates)
    currency_symbol = {'MAD': 'MAD'}.get(display_currency, CURRENCY_SYMBOLS.get(display_currency, display_currency))
    start_date = request.GET.get('start_date')
    end_date = request.GET.get('end_date')

    queryset = Expense.objects.filter(user=request.user, is_deleted=False)

    if start_date:
        queryset = queryset.filter(date__gte=start_date)
    if end_date:
        queryset = queryset.filter(date__lte=end_date)

    queryset = queryset.order_by('-date', '-id')

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Financial Statement"
    ws.views.sheetView[0].showGridLines = True

    font_title = Font(name="Segoe UI", size=15, bold=True, color="0F172A")
    font_meta = Font(name="Segoe UI", size=9, italic=True, color="64748B")
    font_header = Font(name="Segoe UI", size=11, bold=True, color="FFFFFF")
    font_data = Font(name="Segoe UI", size=10, color="334155")
    font_amount = Font(name="Segoe UI", size=10, bold=True, color="047857")
    font_total = Font(name="Segoe UI", size=11, bold=True, color="0F172A")

    fill_header = PatternFill(start_color="0F172A", end_color="0F172A", fill_type="solid")
    fill_date = PatternFill(start_color="F8FAFC", end_color="F8FAFC", fill_type="solid")
    fill_category = PatternFill(start_color="EFF6FF", end_color="EFF6FF", fill_type="solid")
    fill_project = PatternFill(start_color="F5F3FF", end_color="F5F3FF", fill_type="solid")
    fill_amount = PatternFill(start_color="ECFDF5", end_color="ECFDF5", fill_type="solid")
    fill_method = PatternFill(start_color="F0FDFA", end_color="F0FDFA", fill_type="solid")
    fill_total = PatternFill(start_color="E2E8F0", end_color="E2E8F0", fill_type="solid")

    align_center = Alignment(horizontal="center", vertical="center")

    border_thin = Border(
        left=Side(style='thin', color='CBD5E1'),
        right=Side(style='thin', color='CBD5E1'),
        top=Side(style='thin', color='CBD5E1'),
        bottom=Side(style='thin', color='CBD5E1')
    )
    border_total = Border(
        top=Side(style='thin', color='0F172A'),
        bottom=Side(style='double', color='0F172A'),
        left=Side(style='thin', color='CBD5E1'),
        right=Side(style='thin', color='CBD5E1')
    )

    ws['A1'] = "PREMIUM FINANCIAL STATEMENT"
    ws['A1'].font = font_title
    ws.row_dimensions[1].height = 28
    ws['A2'] = f"Currency: {display_currency} | Generated For: {request.user.username} | Date: {timezone.now().strftime('%B %d, %Y')}"
    ws['A2'].font = font_meta
    ws.row_dimensions[2].height = 18
    ws.row_dimensions[3].height = 12

    has_projects = any(exp.project and exp.project != 'None' and exp.project.strip() != '' for exp in queryset)
    if has_projects:
        headers = ['Date', 'Category', 'Project', f'Amount ({display_currency})', 'Method']
        amount_col_idx = 4
    else:
        headers = ['Date', 'Category', f'Amount ({display_currency})', 'Method']
        amount_col_idx = 3

    for col_idx, header in enumerate(headers, 1):
        cell = ws.cell(row=4, column=col_idx, value=header)
        cell.font = font_header
        cell.fill = fill_header
        cell.border = border_thin
        cell.alignment = align_center
    ws.row_dimensions[4].height = 26

    start_row = 5
    for idx, exp in enumerate(queryset):
        final_amount = _row_amount_in_cny(exp, live_rates) * display_multiplier

        date_str = str(exp.date)
        category = exp.category
        method = exp.payment_method

        if has_projects:
            project_text = exp.project if exp.project and exp.project != 'None' and exp.project.strip() != '' else '-'
            row_data = [date_str, category, project_text, round(final_amount, 2), method]
        else:
            row_data = [date_str, category, round(final_amount, 2), method]

        current_row = start_row + idx
        ws.append(row_data)
        ws.row_dimensions[current_row].height = 22

        for col_idx in range(1, len(row_data) + 1):
            cell = ws.cell(row=current_row, column=col_idx)
            cell.border = border_thin
            cell.alignment = align_center

            if col_idx == 1:
                cell.fill = fill_date
                cell.font = font_data
            elif col_idx == 2:
                cell.fill = fill_category
                cell.font = font_data
            elif has_projects and col_idx == 3:
                cell.fill = fill_project
                cell.font = font_data
            elif col_idx == amount_col_idx:
                cell.fill = fill_amount
                cell.font = font_amount
                cell.number_format = f'"{currency_symbol} "#,##0.00'
            else:
                cell.fill = fill_method
                cell.font = font_data

    last_data_row = start_row + len(queryset) - 1
    total_row = last_data_row + 1
    ws.row_dimensions[total_row].height = 25

    amount_col_letter = openpyxl.utils.get_column_letter(amount_col_idx)
    for col_idx in range(1, len(headers) + 1):
        cell = ws.cell(row=total_row, column=col_idx)
        cell.font = font_total
        cell.fill = fill_total
        cell.border = border_total
        cell.alignment = align_center

        if col_idx == 1:
            cell.value = "TOTAL"
        elif col_idx == amount_col_idx:
            cell.value = f"=SUM({amount_col_letter}{start_row}:{amount_col_letter}{last_data_row})"
            cell.number_format = f'"{currency_symbol} "#,##0.00'
        else:
            cell.value = ""

    for col in ws.columns:
        max_len = 0
        col_letter = openpyxl.utils.get_column_letter(col[0].column)
        for cell in col:
            if cell.row < 4:
                continue
            try:
                if cell.value:
                    max_len = max(max_len, len(str(cell.value)))
            except:
                pass
        ws.column_dimensions[col_letter].width = max(max_len + 12, 20)

    buffer = io.BytesIO()
    wb.save(buffer)
    buffer.seek(0)
    response = HttpResponse(buffer.getvalue(), content_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    response['Content-Disposition'] = f'attachment; filename="Expense_Statement_{display_currency}.xlsx"'
    return response

@login_required
def export_pdf_report(request):
    display_currency = (request.GET.get('display_currency') or 'CNY').upper()
    live_rates = get_live_exchange_rates()
    display_multiplier = _display_multiplier(display_currency, live_rates)
    # ReportLab's built-in fonts can't draw Arabic glyphs, so MAD uses "DH".
    currency_symbol = {'MAD': 'DH'}.get(display_currency, CURRENCY_SYMBOLS.get(display_currency, display_currency))

    buffer = io.BytesIO()
    doc = SimpleDocTemplate(buffer, pagesize=letter, rightMargin=40, leftMargin=40, topMargin=40, bottomMargin=40)
    elements = []
    styles = getSampleStyleSheet()

    title_style = styles['Heading1']
    title_style.textColor = colors.HexColor("#0F172A")
    title_style.alignment = 1

    meta_style = styles['Normal']
    meta_style.textColor = colors.HexColor("#64748B")

    elements.append(Paragraph("PREMIUM FINANCIAL STATEMENT", title_style))
    elements.append(Spacer(1, 8))
    elements.append(Paragraph(f"<b>Generated For:</b> {html.escape(request.user.username)} &nbsp;|&nbsp; <b>Currency:</b> {display_currency} ({currency_symbol}) &nbsp;|&nbsp; <b>Date:</b> {timezone.now().strftime('%B %d, %Y')}", meta_style))
    elements.append(Spacer(1, 15))

    start_date = request.GET.get('start_date')
    end_date = request.GET.get('end_date')

    queryset = Expense.objects.filter(user=request.user, is_deleted=False)

    if start_date:
        queryset = queryset.filter(date__gte=start_date)
    if end_date:
        queryset = queryset.filter(date__lte=end_date)

    queryset = queryset.order_by('-date', '-id')

    has_projects = any(exp.project and exp.project != 'None' and exp.project.strip() != '' for exp in queryset)

    if has_projects:
        headers = ['Date', 'Category', 'Project', f'Amount ({display_currency})', 'Method']
        col_widths = [80, 140, 100, 100, 90]
        amount_col_idx = 3
    else:
        headers = ['Date', 'Category', f'Amount ({display_currency})', 'Method']
        col_widths = [100, 180, 130, 120]
        amount_col_idx = 2

    data = [headers]
    total_sum = 0

    for exp in queryset:
        final_amount = _row_amount_in_cny(exp, live_rates) * display_multiplier

        total_sum += final_amount
        amount_text = f"{currency_symbol} {final_amount:,.2f}"

        if has_projects:
            project_text = exp.project if exp.project and exp.project != 'None' and exp.project.strip() != '' else '-'
            data.append([str(exp.date), exp.category, project_text, amount_text, exp.payment_method])
        else:
            data.append([str(exp.date), exp.category, amount_text, exp.payment_method])

    if has_projects:
        data.append(['TOTAL', '', '', f"{currency_symbol} {total_sum:,.2f}", ''])
    else:
        data.append(['TOTAL', '', f"{currency_symbol} {total_sum:,.2f}", ''])

    table = Table(data, colWidths=col_widths, repeatRows=1)
    table_styles = [
        ('BACKGROUND', (0, 0), (-1, 0), colors.HexColor("#0F172A")),
        ('TEXTCOLOR', (0, 0), (-1, 0), colors.whitesmoke),
        ('FONTNAME', (0, 0), (-1, 0), 'Helvetica-Bold'),
        ('FONTSIZE', (0, 0), (-1, 0), 10),
        ('TOPPADDING', (0, 0), (-1, 0), 10),
        ('BOTTOMPADDING', (0, 0), (-1, 0), 10),
        ('ALIGN', (0, 0), (-1, -1), 'CENTER'),
        ('TEXTCOLOR', (0, 1), (-1, -2), colors.HexColor("#334155")),
        ('FONTNAME', (0, 1), (-1, -2), 'Helvetica'),
        ('FONTSIZE', (0, 1), (-1, -2), 9),
        ('TOPPADDING', (0, 1), (-1, -1), 7),
        ('BOTTOMPADDING', (0, 1), (-1, -1), 7),
        ('BACKGROUND', (0, 1), (0, -2), colors.HexColor("#F8FAFC")),
        ('BACKGROUND', (1, 1), (1, -2), colors.HexColor("#EFF6FF")),
        ('GRID', (0, 0), (-1, -1), 0.5, colors.HexColor("#CBD5E1")),
        ('BACKGROUND', (amount_col_idx, 1), (amount_col_idx, -2), colors.HexColor("#ECFDF5")),
        ('TEXTCOLOR', (amount_col_idx, 1), (amount_col_idx, -2), colors.HexColor("#047857")),
        ('FONTNAME', (amount_col_idx, 1), (amount_col_idx, -2), 'Helvetica-Bold'),
        ('BACKGROUND', (0, len(data)-1), (-1, len(data)-1), colors.HexColor("#E2E8F0")),
        ('FONTNAME', (0, len(data)-1), (-1, len(data)-1), 'Helvetica-Bold'),
        ('TEXTCOLOR', (0, len(data)-1), (-1, len(data)-1), colors.HexColor("#0F172A")),
        ('TEXTCOLOR', (amount_col_idx, len(data)-1), (amount_col_idx, len(data)-1), colors.HexColor("#047857")),
        ('LINEABOVE', (0, len(data)-1), (-1, len(data)-1), 1, colors.HexColor("#0F172A")),
        ('LINEBELOW', (0, len(data)-1), (-1, len(data)-1), 2, colors.HexColor("#0F172A")),
    ]

    if has_projects:
        table_styles.append(('BACKGROUND', (2, 1), (2, -2), colors.HexColor("#F5F3FF")))

    table.setStyle(TableStyle(table_styles))
    elements.append(table)

    def add_footer(canvas_obj, doc_obj):
        canvas_obj.saveState()
        canvas_obj.setFont('Helvetica', 8)
        canvas_obj.setFillColor(colors.HexColor("#64748B"))
        canvas_obj.drawRightString(572, 25, f"Page {doc_obj.page} | Confidential Financial Report")
        canvas_obj.restoreState()

    doc.build(elements, onFirstPage=add_footer, onLaterPages=add_footer)
    buffer.seek(0)
    return FileResponse(buffer, as_attachment=True, filename=f'Financial_Statement_{display_currency}.pdf')

# ---------- Recycle bin actions ----------
# These change data, so they only accept POST (with the CSRF token). Before, a plain
# GET link could delete records, e.g. from an <img src> on another site.

@login_required
@require_POST
def delete_expense(request, expense_id):
    expense = get_object_or_404(Expense, id=expense_id, user=request.user)
    expense.is_deleted = True
    expense.save()
    return redirect('dashboard')


@login_required
def recycle_bin(request):
    deleted_expenses = Expense.objects.filter(user=request.user, is_deleted=True).order_by('-date', '-id')
    deleted_ledgers = (
        SocialLedger.objects.filter(user=request.user, is_deleted=True)
        .select_related('contact')
        .order_by('-date', '-id')
    )
    return render(request, 'expenses/recycle_bin.html', {
        'expenses': deleted_expenses,
        'ledgers': deleted_ledgers
    })


@login_required
@require_POST
def restore_expense(request, expense_id):
    expense = get_object_or_404(Expense, id=expense_id, user=request.user)
    expense.is_deleted = False
    expense.save()
    return redirect('recycle_bin')


@login_required
@require_POST
def permanent_delete(request, expense_id):
    expense = get_object_or_404(Expense, id=expense_id, user=request.user)
    expense.delete()
    return redirect('recycle_bin')


@login_required
@require_POST
def restore_ledger(request, ledger_id):
    ledger = get_object_or_404(SocialLedger, id=ledger_id, user=request.user)
    ledger.is_deleted = False
    ledger.save()
    return redirect('recycle_bin')


@login_required
@require_POST
def permanent_delete_ledger(request, ledger_id):
    ledger = get_object_or_404(SocialLedger, id=ledger_id, user=request.user)
    ledger.delete()
    return redirect('recycle_bin')


@login_required
@require_POST
def delete_ledger(request, ledger_id):
    ledger = get_object_or_404(SocialLedger, id=ledger_id, user=request.user)
    ledger.is_deleted = True
    ledger.save()
    return redirect('trust_vault')


# ---------- Registration ----------

def register(request):
    if request.method == 'POST':
        form = CustomRegistrationForm(request.POST)
        if form.is_valid():
            user = form.save(commit=False)
            user.is_active = False
            user.save()
            otp_obj, _created = EmailVerificationOTP.objects.get_or_create(user=user)
            otp_obj.generate_otp()
            try:
                send_mail(
                    'Your Finance Tracker Verification Code',
                    f'Hello {user.username},\n\nYour 6-digit code is: {otp_obj.otp}\n'
                    f'It expires in {OTP_TTL_MINUTES} minutes.',
                    settings.DEFAULT_FROM_EMAIL,
                    [user.email],
                    fail_silently=False,
                )
            except Exception:
                logger.exception("Could not send registration OTP")
                form.add_error(None, "We couldn't send the verification email. Please try again in a moment.")
                return render(request, 'expenses/register.html', {'form': form})
            request.session['verifying_user_id'] = user.id
            return redirect('verify_otp')
    else:
        form = CustomRegistrationForm()
    return render(request, 'expenses/register.html', {'form': form})


def verify_otp_view(request):
    if request.method == 'POST':
        user_id = request.session.get('verifying_user_id')
        user = User.objects.filter(id=user_id, is_active=False).first() if user_id else None
        otp_obj = EmailVerificationOTP.objects.filter(user=user).first() if user else None
        if not otp_obj:
            return redirect('register')

        # check_code() enforces the 10-minute expiry and the wrong-guess limit.
        error = otp_obj.check_code(request.POST.get('otp'))
        if error:
            if not EmailVerificationOTP.objects.filter(pk=otp_obj.pk).exists():
                # Code expired or too many attempts: start the sign-up again.
                request.session.pop('verifying_user_id', None)
            return render(request, 'expenses/verify_otp.html', {'error': error})

        user.is_active = True
        user.save()
        otp_obj.delete()
        request.session.pop('verifying_user_id', None)
        login(request, user, backend='django.contrib.auth.backends.ModelBackend')
        return redirect('dashboard')
    return render(request, 'expenses/verify_otp.html')


def home(request):
    return render(request, 'expenses/home.html')


# ---------- Account settings ----------

@login_required
def account_settings(request):
    profile, _created = UserProfile.objects.get_or_create(user=request.user)

    # Sorted list of standard timezones (e.g. 'Asia/Shanghai'); '/' skips 'Zulu' etc.
    all_tzs = sorted([tz for tz in zoneinfo.available_timezones() if '/' in tz])

    context = {
        'all_timezones': all_tzs,
        'current_tz': profile.timezone,
        'profile': profile,
    }
    return render(request, 'expenses/settings.html', context)


ALLOWED_AVATAR_TYPES = {'image/jpeg', 'image/png', 'image/gif', 'image/webp'}
MAX_AVATAR_BYTES = 5 * 1024 * 1024


@login_required
@require_POST
def upload_avatar(request):
    upload = request.FILES.get('avatar')
    if not upload:
        return JsonResponse({'success': False, 'error': 'No file uploaded'})
    if upload.content_type not in ALLOWED_AVATAR_TYPES:
        return JsonResponse({'success': False, 'error': 'Please upload a JPG, PNG, GIF or WEBP image.'})
    if upload.size > MAX_AVATAR_BYTES:
        return JsonResponse({'success': False, 'error': 'Image must be smaller than 5 MB.'})

    profile, _created = UserProfile.objects.get_or_create(user=request.user)
    profile.image = upload
    profile.save()
    return JsonResponse({'success': True, 'image_url': profile.image.url})


# Email/password change: the OTP lives in the session together with its creation time
# and a wrong-guess counter, mirroring EmailVerificationOTP.check_code().
SESSION_OTP = 'auth_otp'
SESSION_OTP_ACTION = 'auth_action'
SESSION_OTP_TIME = 'auth_otp_created'
SESSION_OTP_ATTEMPTS = 'auth_otp_attempts'


def _clear_session_otp(request):
    for key in (SESSION_OTP, SESSION_OTP_ACTION, SESSION_OTP_TIME, SESSION_OTP_ATTEMPTS):
        request.session.pop(key, None)


def _check_session_otp(request, entered):
    """Return None when the session OTP matches, otherwise an error message."""
    saved = request.session.get(SESSION_OTP)
    created = request.session.get(SESSION_OTP_TIME, 0)
    if not saved or timezone.now().timestamp() - created > OTP_TTL_MINUTES * 60:
        _clear_session_otp(request)
        return 'Invalid or expired verification code.'
    if not secrets.compare_digest(str(saved), str(entered or '').strip()):
        attempts = request.session.get(SESSION_OTP_ATTEMPTS, 0) + 1
        if attempts >= OTP_MAX_ATTEMPTS:
            _clear_session_otp(request)
            return 'Too many incorrect attempts. Please request a new code.'
        request.session[SESSION_OTP_ATTEMPTS] = attempts
        return 'Invalid or expired verification code.'
    return None


@login_required
@require_POST
def request_otp(request):
    action = request.POST.get('action')
    if action not in ('email', 'password'):
        return JsonResponse({'success': False, 'error': 'Unknown action.'})

    if action == 'password':
        if not request.user.check_password(request.POST.get('current_password')):
            return JsonResponse({'success': False, 'error': 'Incorrect current password. Please try again.'})

    if not request.user.email:
        return JsonResponse({'success': False, 'error': 'Your account has no email address to send the code to.'})

    otp = generate_otp_code()
    request.session[SESSION_OTP] = otp
    request.session[SESSION_OTP_ACTION] = action
    request.session[SESSION_OTP_TIME] = timezone.now().timestamp()
    request.session[SESSION_OTP_ATTEMPTS] = 0

    subject = f"Finance Tracker: Update your {action}"
    username = html.escape(request.user.username)
    # Table layout because email clients (like Gmail) need it for reliable styling.
    html_message = f"""
        <!DOCTYPE html>
        <html>
        <body style="background-color: #f4f4f5; font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; padding: 40px 0; margin: 0;">
            <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #f4f4f5;">
                <tr>
                    <td align="center" style="padding: 40px 0;">
                        <table width="600" border="0" cellspacing="0" cellpadding="0" style="background-color: #ffffff; border-radius: 8px; box-shadow: 0 4px 6px rgba(0,0,0,0.05); overflow: hidden;">
                            <tr>
                                <td align="center" style="padding: 30px 20px; border-bottom: 1px solid #f3f4f6;">
                                    <h1 style="margin: 0; color: #0f172a; font-size: 24px; font-weight: 900;">Finance Tracker</h1>
                                </td>
                            </tr>
                            <tr>
                                <td style="padding: 40px 30px;">
                                    <h2 style="margin-top: 0; color: #1e293b; font-size: 20px;">Security Verification</h2>
                                    <p style="color: #475569; font-size: 16px;">Hello <strong>{username}</strong>,</p>
                                    <p style="color: #475569; font-size: 16px; line-height: 1.5;">We received a request to update the {action} for your Finance Tracker account. Use the 6-digit verification code below to securely authorize this change. It expires in {OTP_TTL_MINUTES} minutes.</p>
                                    <div style="text-align: center; margin: 35px 0;">
                                        <span style="display: inline-block; background-color: #06b6d4; color: #ffffff; font-size: 32px; font-weight: bold; letter-spacing: 12px; padding: 15px 30px 15px 42px; border-radius: 8px;">{otp}</span>
                                    </div>
                                    <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 30px 0;">
                                    <p style="color: #64748b; font-size: 14px; line-height: 1.5; margin-bottom: 0;">If you did not request this, you can safely ignore this email. Your account remains fully secure.</p>
                                </td>
                            </tr>
                        </table>
                        <table width="600" border="0" cellspacing="0" cellpadding="0">
                            <tr>
                                <td align="center" style="padding-top: 20px;">
                                    <p style="color: #94a3b8; font-size: 12px;">&copy; {timezone.now().year} Finance Tracker. Secure automated message.</p>
                                </td>
                            </tr>
                        </table>
                    </td>
                </tr>
            </table>
        </body>
        </html>
        """
    plain_message = (
        f"Your 6-digit verification code to update your {action} is: {otp}\n"
        f"It expires in {OTP_TTL_MINUTES} minutes.\n\n"
        "If you did not request this, please secure your account."
    )

    try:
        send_mail(
            subject,
            plain_message,
            settings.DEFAULT_FROM_EMAIL,
            [request.user.email],
            fail_silently=False,
            html_message=html_message,
        )
    except Exception:
        logger.exception("Could not send account-change OTP")
        _clear_session_otp(request)
        return JsonResponse({'success': False, 'error': "We couldn't send the email right now. Please try again later."})
    return JsonResponse({'success': True})


@login_required
@require_POST
def verify_and_update(request):
    action = request.session.get(SESSION_OTP_ACTION)
    error = _check_session_otp(request, request.POST.get('otp'))
    if error:
        return JsonResponse({'success': False, 'error': error})

    user = request.user
    if action == 'email':
        new_email = (request.POST.get('new_email') or '').strip().lower()
        try:
            validate_email(new_email)
        except ValidationError:
            return JsonResponse({'success': False, 'error': 'Please enter a valid email address.'})
        if User.objects.filter(email__iexact=new_email).exclude(pk=user.pk).exists():
            return JsonResponse({'success': False, 'error': 'That email is already used by another account.'})
        user.email = new_email
        user.save()

    elif action == 'password':
        new_password = request.POST.get('new_password') or ''
        try:
            validate_password(new_password, user=user)
        except ValidationError as exc:
            return JsonResponse({'success': False, 'error': ' '.join(exc.messages)})
        user.set_password(new_password)
        user.save()
        # Keep this browser logged in; sign the desktop app out everywhere else.
        update_session_auth_hash(request, user)
        from rest_framework.authtoken.models import Token
        Token.objects.filter(user=user).delete()
    else:
        _clear_session_otp(request)
        return JsonResponse({'success': False, 'error': 'Invalid or expired verification code.'})

    # One-time use: the code can't be replayed.
    _clear_session_otp(request)
    return JsonResponse({'success': True})


@login_required
@require_POST
def verify_otp_only(request):
    # Step 2 of the settings flow: check the code without consuming it.
    error = _check_session_otp(request, request.POST.get('otp'))
    if error:
        return JsonResponse({'success': False, 'error': error})
    return JsonResponse({'success': True})


def _request_data(request):
    if 'application/json' in (request.content_type or ''):
        try:
            data = json.loads(request.body or b'{}')
        except json.JSONDecodeError:
            return None
        return data if isinstance(data, dict) else None
    return request.POST


def _as_bool(value):
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in ('1', 'true', 'on', 'yes')


@login_required
@require_POST
def update_preferences(request):
    data = _request_data(request)
    if data is None:
        return JsonResponse({'success': False, 'error': 'Invalid data.'})

    profile, _created = UserProfile.objects.get_or_create(user=request.user)

    raw_currency = (
        data.get('currency') or
        data.get('default_currency') or
        data.get('default_base_currency') or
        data.get('display_currency')
    )
    if raw_currency:
        code = str(raw_currency).strip()[:3].upper()
        if len(code) == 3 and code.isalpha():
            profile.default_currency = code

    tz = (data.get('timezone') or '').strip()
    if tz:
        if tz not in zoneinfo.available_timezones():
            return JsonResponse({'success': False, 'error': 'Unknown timezone.'})
        profile.timezone = tz

    # These two toggles were sent by the settings page but never saved, so
    # Trust Vault reminder emails could never be switched on.
    if 'monthly_reports' in data:
        profile.monthly_reports = _as_bool(data.get('monthly_reports'))
    if 'trust_vault_reminders' in data:
        profile.trust_vault_reminders = _as_bool(data.get('trust_vault_reminders'))

    profile.save()
    return JsonResponse({'success': True})


@login_required
@require_POST
def update_profile(request):
    data = _request_data(request)
    if data is None:
        return JsonResponse({'success': False, 'error': 'Invalid data.'})

    user = request.user
    profile, _created = UserProfile.objects.get_or_create(user=user)

    new_username = (data.get('username') or '').strip()
    if new_username and new_username != user.username:
        if len(new_username) > 150:
            return JsonResponse({'success': False, 'error': 'Username is too long.'})
        if User.objects.filter(username__iexact=new_username).exclude(pk=user.pk).exists():
            return JsonResponse({'success': False, 'error': 'That username is already taken.'})
        user.username = new_username
        user.save()

    if 'phone' in data:
        profile.phone_number = (data.get('phone') or '')[:20] or None
    if 'occupation' in data:
        profile.occupation = (data.get('occupation') or '')[:100] or None
    if 'website' in data:
        website = (data.get('website') or '').strip()
        if website:
            if not website.startswith(('http://', 'https://')):
                website = 'https://' + website
            try:
                URLValidator()(website)
            except ValidationError:
                return JsonResponse({'success': False, 'error': 'Please enter a valid website address.'})
        profile.website = website or None
    if 'bio' in data:
        profile.bio = data.get('bio') or None

    profile.save()
    return JsonResponse({'success': True})


def trigger_reminders(request):
    """Called by an external cron job: /api/trigger-reminders/?cron_key=<CRON_SECRET>."""
    expected = getattr(settings, 'CRON_SECRET', '')
    provided = request.GET.get('cron_key') or request.headers.get('X-Cron-Key') or ''
    if not expected or not secrets.compare_digest(provided, expected):
        return HttpResponse("Unauthorized", status=401)

    try:
        call_command('send_due_reminders')
        return HttpResponse("Reminders executed successfully.")
    except Exception:
        logger.exception("Reminder job failed")
        return HttpResponse("Reminder job failed. Check the server logs.", status=500)
